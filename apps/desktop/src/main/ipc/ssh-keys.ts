import type { SshKeyGenerateInput, SshKeyInstallInput } from "@shared";
import { clipboard, ipcMain } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import { installSshPublicKeyWithAwsSupport } from "./aws-ec2-authorized-key";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";

export function registerSshKeyIpcHandlers(ctx: MainIpcContext): void {
  handleSave(
    ipcChannels.sshKeys.generate,
    async (_event, input: SshKeyGenerateInput) => ctx.generateSshKey(input),
  );

  ipcMain.handle(
    ipcChannels.sshKeys.copyPublicKey,
    async (_event, secretRef: string) => {
      const material = await ctx.resolveSshPublicKey(secretRef);
      await clipboard.writeText(material.publicKey);
    },
  );

  handleSave(
    ipcChannels.sshKeys.install,
    async (_event, input: SshKeyInstallInput) =>
      installSshPublicKeyWithAwsSupport(ctx, input),
  );
}
