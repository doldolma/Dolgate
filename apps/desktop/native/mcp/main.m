#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <libproc.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

// Electron passes the connected socket as descriptor 3. Never trust a PID from JSON.
static NSDictionary *signature(NSDictionary *attrs) {
    SecCodeRef code = NULL;
    if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attrs, 0, &code)) return nil;
    CFDictionaryRef info = NULL;
    SecRequirementRef anchor = NULL;
    SecRequirementCreateWithString(CFSTR("anchor apple generic"), 0, &anchor);
    BOOL trusted = anchor && SecCodeCheckValidity(code, 0, anchor) == errSecSuccess;
    if (anchor) CFRelease(anchor);
    SecCodeCopySigningInformation(code, kSecCSSigningInformation | kSecCSDynamicInformation, &info);
    CFRelease(code);
    NSDictionary *fields = CFBridgingRelease(info);
    NSString *identifier = fields[(__bridge id)kSecCodeInfoIdentifier];
    NSString *team = fields[(__bridge id)kSecCodeInfoTeamIdentifier];
    if (!trusted || !identifier || !team) return nil;
    return @{@"team":team, @"id":identifier};
}

static NSDictionary *identify(BOOL packaged) {
    audit_token_t token;
    socklen_t size = sizeof(token);
    if (getsockopt(3, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) || size != sizeof(token)) return nil;
    pid_t pid = token.val[5];
    char peer[PROC_PIDPATHINFO_MAXSIZE], self[PROC_PIDPATHINFO_MAXSIZE];
    if (token.val[1] != geteuid() || !proc_pidpath(pid, peer, sizeof(peer)) ||
        !proc_pidpath(getpid(), self, sizeof(self)) || strcmp(peer,self)) return nil;
    NSDictionary *bridge = signature(@{(__bridge id)kSecGuestAttributeAudit:[NSData dataWithBytes:&token length:size]});
    if (packaged && !bridge) return nil;
    struct proc_bsdinfo b = {};
    if (proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&b,sizeof(b)) != sizeof(b) || b.pbi_ppid<=1) return nil;
    NSDictionary *parent = signature(@{(__bridge id)kSecGuestAttributePid:@(b.pbi_ppid)});
    struct proc_bsdinfo after = {};
    if (proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&after,sizeof(after)) != sizeof(after) ||
        after.pbi_ppid!=b.pbi_ppid || after.pbi_start_tvsec!=b.pbi_start_tvsec ||
        after.pbi_start_tvusec!=b.pbi_start_tvusec) return nil;
    char executable[PROC_PIDPATHINFO_MAXSIZE];
    if (!parent || !proc_pidpath(b.pbi_ppid,executable,sizeof(executable))) return nil;
    NSString *path=[NSString stringWithUTF8String:executable];
    // Bind the product identifier to the actual executable and its bundle layout.
    NSDictionary *products=@{@"codex":@"codex", @"com.openai.codex":@"Codex.app/Contents/MacOS/Codex",
        @"com.anthropic.claudefordesktop":@"Claude.app/Contents/MacOS/Claude",
        @"com.anthropic.claude-code":@"claude"};
    NSString *suffix=products[parent[@"id"]];
    BOOL matches=suffix && [path hasSuffix:[@"/" stringByAppendingString:suffix]];
    if ([parent[@"id"] isEqual:@"com.anthropic.claude-code"] && [path containsString:@"/claude/versions/"]) matches=YES;
    return @{@"team":parent[@"team"],@"id":parent[@"id"],@"productPath":@(matches),@"pid":@(pid)};
}

static void emit(NSDictionary *value) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
    flockfile(stdout);
    fwrite(data.bytes,1,data.length,stdout);
    puts(""); fflush(stdout); funlockfile(stdout);
}

static NSDictionary *failure(NSString *reason) {
    return @{@"ready":@NO,@"reason":reason,@"appRunning":NSNull.null,@"mcpEnabled":NSNull.null,
             @"authenticated":NSNull.null,@"vaultUnlocked":NSNull.null};
}

static NSString *owner;
static NSDictionary *request(const char *path, NSDictionary *params) {
    struct sockaddr_un addr = {.sun_family=AF_UNIX};
    if (strlcpy(addr.sun_path,path,sizeof(addr.sun_path)) >= sizeof(addr.sun_path)) return failure(@"invalid_path");
    int fd = socket(AF_UNIX,SOCK_STREAM,0);
    if (fd<0) return failure(@"app_unreachable");
    struct timeval timeout = {16,0};
    setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
    NSMutableData *buf = [NSMutableData data];
    if (!connect(fd,(void*)&addr,sizeof(addr))) {
        audit_token_t token;
        socklen_t size=sizeof(token);
        if(getsockopt(fd,SOL_LOCAL,LOCAL_PEERTOKEN,&token,&size)||size!=sizeof(token)||token.val[1]!=geteuid()){close(fd);return failure(@"unverified_server");}
        NSDictionary *selfSig=signature(@{(__bridge id)kSecGuestAttributePid:@(getpid())});
        #ifdef RELEASE_BRIDGE
        if(!selfSig){close(fd);return failure(@"unverified_server");}
        #endif
        if(selfSig){
            NSDictionary *app=signature(@{(__bridge id)kSecGuestAttributeAudit:[NSData dataWithBytes:&token length:size]});
            if(![app[@"team"] isEqual:selfSig[@"team"]]||![app[@"id"] isEqual:@"com.electron.dolgate"]){close(fd);return failure(@"unverified_server");}
        }
        NSMutableData *data=[[NSJSONSerialization dataWithJSONObject:@{@"owner":owner,@"minVersion":@1,@"maxVersion":@1,@"name":params[@"name"],@"arguments":params[@"arguments"]?:@{},@"version":@1} options:0 error:nil] mutableCopy];
        [data appendBytes:"\n" length:1];
        setsockopt(fd,SOL_SOCKET,SO_SNDTIMEO,&timeout,sizeof(timeout));
        for(size_t off=0;off<data.length;){
            ssize_t written=write(fd,(const char*)data.bytes+off,data.length-off);
            if(written<=0){close(fd);return failure(@"app_unreachable");}
            off+=written;
        }
        char block[8192]; ssize_t n;
        while (buf.length<8388608 && (n=read(fd,block,sizeof(block)))>0) [buf appendBytes:block length:n];
    }
    close(fd);
    id data = buf.length ? [NSJSONSerialization JSONObjectWithData:buf options:0 error:nil] : nil;
    if (![data isKindOfClass:NSDictionary.class]) return failure(@"app_unreachable");
    if (![data[@"version"] isEqual:@1]) return failure(@"protocol_mismatch");
    return data;
}

static NSDictionary *handle(NSDictionary *req, const char *path, NSArray *tools) {
    NSString *method = req[@"method"];
    id params = req[@"params"];
    if (![params isKindOfClass:NSDictionary.class]) params = @{};
    if ([method isEqual:@"initialize"]) {
        id v = params[@"protocolVersion"];
        if (![@[@"2024-11-05",@"2025-03-26",@"2025-06-18",@"2025-11-25"] containsObject:v]) v=@"2025-11-25";
        return @{@"protocolVersion":v,@"capabilities":@{@"tools":@{}},
                 @"serverInfo":@{@"name":@"dolgate",@"version":@"0.1.0"}};
    }
    if ([method isEqual:@"ping"]) return @{};
    if ([method isEqual:@"tools/list"]) return @{@"tools":tools};
    if (![method isEqual:@"tools/call"]) return nil;
    id name = params[@"name"];
    if (![[tools valueForKey:@"name"] containsObject:name]) return nil;
    BOOL query = [name isEqual:@"get_status"];
    id meta=params[@"_meta"];
    id token=[meta isKindOfClass:NSDictionary.class] ? meta[@"progressToken"] : nil;
    BOOL report=[token isKindOfClass:NSNumber.class] || [token isKindOfClass:NSString.class];
    if(report) emit(@{@"jsonrpc":@"2.0",@"method":@"notifications/progress",@"params":@{@"progressToken":token,@"progress":@0,@"message":@"Contacting Dolgate"}});
    NSDictionary *value = request(path,params);
    if(report) emit(@{@"jsonrpc":@"2.0",@"method":@"notifications/progress",@"params":@{@"progressToken":token,@"progress":@1,@"message":value[@"state"]?:@"Response received"}});
    BOOL error = !query && ((!value[@"state"] && value[@"reason"] && value[@"reason"]!=NSNull.null) || [@[@"failed",@"unknown",@"cancelled"] containsObject:value[@"state"]?:@""]);
    NSData *json = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
    NSString *text = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    return @{@"isError":@(error),@"content":@[@{@"type":@"text",@"text":text}]};
}

int main(int argc,char **argv) {
    @autoreleasepool {
        if (argc!=3) return 2;
        if (!strcmp(argv[1],"--identify")) {
            NSDictionary *peer = identify(!strcmp(argv[2],"packaged"));
            if (!peer) return 1;
            emit(peer); return 0;
        }
        if (strcmp(argv[1],"--socket")) return 2;
        signal(SIGPIPE,SIG_IGN);
        owner=NSUUID.UUID.UUIDString;
        #include "tools.inc"
        NSArray *tools = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:tools_json length:sizeof(tools_json)] options:0 error:nil];
        NSOperationQueue *calls=[NSOperationQueue new];
        calls.maxConcurrentOperationCount=12;
        char *line = malloc(1024*1024);
        while (fgets(line,1024*1024,stdin)) @autoreleasepool {
            if (!strchr(line,'\n')) return 2;
            id req = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:line length:strlen(line)] options:0 error:nil];
            if (![req isKindOfClass:NSDictionary.class]) {
                emit(@{@"jsonrpc":@"2.0",@"id":NSNull.null,@"error":@{@"code":@(-32700),@"message":@"Parse error"}});continue;
            }
            if (!req[@"id"]) continue;
            void (^respond)(void)=^{
                @autoreleasepool {
            NSDictionary *result = handle(req,argv[2],tools);
            if (result) emit(@{@"jsonrpc":@"2.0",@"id":req[@"id"],@"result":result});
            else emit(@{@"jsonrpc":@"2.0",@"id":req[@"id"],@"error":@{@"code":@(-32601),@"message":@"Unsupported method or tool"}});
                }
            };
            if([req[@"method"] isEqual:@"tools/call"] && calls.operationCount<64)
                [calls addOperationWithBlock:respond];
            else respond();
        }
        [calls waitUntilAllOperationsAreFinished];
        free(line);
    }
}
