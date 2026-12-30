package sync

import (
	"fmt"
	"strings"
)

type Kind string

// 서버가 아는 kind 목록은 없다.
//
// 저장소는 (user_id, kind, id) → 암호화 페이로드일 뿐이고, 서버는 내용을 볼 수 없다(E2EE).
// 그런데도 kind 를 열거해 두면 클라이언트가 동기화 항목을 하나 늘릴 때마다 서버를 고치고
// 배포해야 한다. 그 결합만 있고 얻는 것은 "오타 난 kind 가 저장됨"을 막는 정도라서, 열거
// 대신 형식 검사를 둔다.
//
// 아래 상수는 서버가 알아야 해서가 아니라 테스트와 로그에서 쓰기 위한 것이다.
const (
	KindGroups       Kind = "groups"
	KindHosts        Kind = "hosts"
	KindSecrets      Kind = "secrets"
	KindKnownHosts   Kind = "knownHosts"
	KindPortForwards Kind = "portForwards"
	KindDNSOverrides Kind = "dnsOverrides"
	KindPreferences  Kind = "preferences"
	KindAWSProfiles  Kind = "awsProfiles"
	KindSnippets     Kind = "snippets"
)

// legacyWireKinds 는 Payload 가 명명 필드 구조체였을 때 응답에 **항상** 있던 kind 다.
// 맵으로 바꾸면서 레코드가 0개인 kind 는 키째로 사라졌는데, 그때 이미 배포돼 있던
// 클라이언트 중에는 없는 키를 빈 배열로 다루지 않고 그대로 읽어 던지는 것이 있다
// (모바일 1.9.x — 그 예외가 복호화 실패와 구분되지 않아 "데이터가 손상됐다"로 뜬다).
// 서버는 고쳐서 다시 올리면 되지만 스토어에 나간 앱은 그럴 수 없으므로, 응답에서만
// 옛 모양을 유지한다.
//
// **이 목록은 늘리지 않는다.** 새 kind 까지 채우기 시작하면 "서버는 kind 를 모른다"는
// 규칙이 도로 무너진다. 여기 아홉 개는 구조체 시절의 필드 그대로이고, 그 시절 클라이언트가
// 다 사라지면 이 셋도 통째로 지우면 된다.
var legacyWireKinds = []Kind{
	KindGroups,
	KindHosts,
	KindSecrets,
	KindKnownHosts,
	KindPortForwards,
	KindDNSOverrides,
	KindPreferences,
	KindAWSProfiles,
	KindSnippets,
}

// WithLegacyWireKinds 는 위 kind 들이 빠짐없이 담긴 사본을 돌려준다. 응답 직전에만 쓴다 —
// 저장소가 읽어 온 스냅샷 자체는 "있는 것만 있는" 상태로 두어야, 서버가 kind 를 아는 척하는
// 코드가 여기 말고 다른 데로 번지지 않는다.
func (p Payload) WithLegacyWireKinds() Payload {
	filled := make(Payload, len(p)+len(legacyWireKinds))
	for kind, records := range p {
		filled[kind] = records
	}
	for _, kind := range legacyWireKinds {
		if _, ok := filled[kind]; !ok {
			// nil 슬라이스는 JSON 에서 null 이다 — 빈 배열이어야 옛 클라이언트가 읽는다.
			filled[kind] = []Record{}
		}
	}
	return filled
}

// MaxKindLength 는 kind 이름의 상한이다. 컬럼 정의(varchar(64))와 맞춘다.
const MaxKindLength = 64

// MaxKindsPerPush 는 한 번의 push 가 담을 수 있는 kind 수다. 열거를 없앤 대신 폭주를
// 막는 장치다 — 정상 클라이언트는 열 몇 개면 충분하다.
const MaxKindsPerPush = 64

// ValidateKind 는 kind 가 저장 가능한 형식인지 본다. 어떤 kind 인지는 묻지 않는다.
func ValidateKind(kind Kind) error {
	name := string(kind)
	if name == "" {
		return fmt.Errorf("sync kind is empty")
	}
	if len(name) > MaxKindLength {
		return fmt.Errorf("sync kind is too long: %d > %d", len(name), MaxKindLength)
	}
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
		default:
			return fmt.Errorf("invalid sync kind: %s", name)
		}
	}
	return nil
}

type Record struct {
	ID               string  `json:"id"`
	EncryptedPayload string  `json:"encrypted_payload"`
	UpdatedAt        string  `json:"updated_at"`
	DeletedAt        *string `json:"deleted_at,omitempty"`
	// BaseUpdatedAt 은 올릴 때만 온다 — 앱이 보고 고친 판의 updated_at(서버가 준 글자 그대로, 서버에 없던 것이면
	// 빈 글). 그 사이 다른 기기가 고쳐 지금 판이 다르면 쓰지 않는다: 앱이 받아서 합친 뒤 다시 올린다. 보내지 않는
	// 옛 앱은 예전처럼 나중에 쓴 것이 이긴다.
	BaseUpdatedAt *string `json:"base_updated_at,omitempty"`
}

// Payload 는 kind → 레코드다.
//
// 맵이지만 와이어 포맷은 명명된 필드였을 때와 같다 — {"hosts":[…],"snippets":[…]}. 그래서
// 구버전 클라이언트와 섞여도 문제가 없다. 모르는 kind 는 서로 무시할 뿐이고, push 는 upsert
// 라서 "안 보낸 kind" 가 지워지지도 않는다.
type Payload map[Kind][]Record

// Validate 는 push 로 들어온 페이로드의 kind 들을 검사한다.
func (p Payload) Validate() error {
	if len(p) > MaxKindsPerPush {
		return fmt.Errorf("too many sync kinds: %d > %d", len(p), MaxKindsPerPush)
	}
	for kind := range p {
		if err := ValidateKind(kind); err != nil {
			return err
		}
	}
	return nil
}

// Kinds 는 결정적 순서로 kind 를 돌려준다. 맵 순회 순서에 결과가 흔들리면 안 되는 곳에서
// 쓴다(트랜잭션 내 쓰기 순서 등).
func (p Payload) Kinds() []Kind {
	kinds := make([]Kind, 0, len(p))
	for kind := range p {
		kinds = append(kinds, kind)
	}
	for i := 1; i < len(kinds); i += 1 {
		for j := i; j > 0 && strings.Compare(string(kinds[j-1]), string(kinds[j])) > 0; j -= 1 {
			kinds[j-1], kinds[j] = kinds[j], kinds[j-1]
		}
	}
	return kinds
}
