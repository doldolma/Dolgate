# AI Agent Access (MCP) Guide

**English** | [한국어](./mcp.ko.md)

Dolgate includes an MCP server that lets AI agents such as Claude Code, Codex, and Cursor work on your saved hosts. **You never hand an SSH key or password to the agent.** The agent asks Dolgate, and Dolgate connects the same way it does when you click the host yourself, including jump hosts, AWS SSM, Warpgate, and tailnets.

MCP is **off by default**. It is available in the desktop app (macOS, Windows, Linux) from version 1.10.1.

> This is separate from the [AI assistant](./desktop.md#ai-assistant), the panel inside Dolgate that answers questions about the session you are looking at. MCP is for agents that run outside Dolgate.

## Getting started

1. On the Home screen, click **MCP** (the plug icon) at the bottom of the sidebar, then click **Turn on**.
2. If some hosts need extra care, such as production servers, open the **Host permissions** tab and set them to **Ask each time** or **Block** first. Otherwise agents connect to every host without asking.
3. In the **Agent connections** tab, click **Register** next to your agent. Dolgate adds itself to that agent's configuration file.
4. Quit the agent completely and start it again (for Claude Desktop, closing the window is not enough), then ask for something in a new chat, for example *"Check the disk usage on web-01 with Dolgate."*
5. If Dolgate opens a window asking whether to allow the program, click **Allow**. Some agents are allowed without asking (see [Allowing an agent](#allowing-an-agent)).

If Dolgate is closed, it opens in the background when an agent needs it. It has to be signed in (or used with **Skip sign-in**) and unlocked; if it is not, the agent tells you. It stays closed if MCP is off, or if you quit it while an agent was using it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./images/mcp-agents-dark.png">
  <img alt="MCP screen with the Agent connections tab open, listing registered agents and the programs allowed to use Dolgate" src="./images/mcp-agents.png">
</picture>

## Supported agents

Dolgate finds these agents on your computer, so you can register each one with a click.

| Agent | Configuration file |
|---|---|
| Claude Desktop | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`<br>Windows `%APPDATA%\Claude\claude_desktop_config.json`<br>Linux `~/.config/Claude/claude_desktop_config.json` |
| Claude Code | `~/.claude.json` |
| Codex (CLI, IDE extension, and Codex in the ChatGPT app) | `~/.codex/config.toml` |
| Cursor | `~/.cursor/mcp.json` |
| GitHub Copilot (VS Code, Copilot CLI) | `~/.copilot/mcp-config.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` |

- On Windows, a new installation of Claude Desktop usually keeps its configuration file in `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude` instead. Dolgate then registers in that file.
- Regular ChatGPT chats cannot use Dolgate. They connect only to MCP servers reached over the internet, and Dolgate accepts connections only on this computer. In the ChatGPT app, use Codex.
- If an installed agent shows **Not detected**, click **Locate** and choose its app or executable.
- Before changing a file, Dolgate keeps the previous version next to it as `<file name>.dolgate.bak`.
- **Remove** takes the entry out again. Entries you added by hand are left alone.

### Other agents

Any agent that can start a local (stdio) MCP server works. At the bottom of the **Agent connections** tab, open **Manual setup (JSON · TOML · command line)**, copy the form your agent expects, and paste it into that agent's MCP settings. The JSON looks like this:

```json
{
  "mcpServers": {
    "dolgate": {
      "command": "<path to dolgate-mcp>",
      "args": ["--socket", "<path to the socket>"]
    }
  }
}
```

Both paths differ from computer to computer, so copy the entry from the app rather than from this page.

## Allowing an agent

Registering only tells the agent where Dolgate is; it does not give permission. When an agent first connects, Dolgate either allows it automatically or asks you.

- **Allowed automatically** — Claude Desktop, Claude Code, Codex, VS Code (GitHub Copilot), Cursor, and Antigravity on macOS and Windows, when Dolgate can confirm both the code signature and the usual install location.
- **Asked once per program** — everything else: unsigned programs, known apps running from an unusual place, and programs not listed above, such as Copilot CLI. On Linux, where code signatures cannot be checked, Dolgate asks about every program. A small window offers **Allow**, **Block**, and **Later**; if you choose **Later**, you can decide under **Agent access**.

An allowed agent works without asking again, within your [host permissions](#host-permissions). That covers running commands and transferring files, and also creating, changing, and deleting hosts, groups, port forwards, and snippets.

If the window warns about a general-purpose runtime, the agent is running on a program such as `node` that runs many different scripts. Allowing it lets every script run by that program use Dolgate.

You can change this at any time under **Agent access** in the **Agent connections** tab. After **Forget**, Dolgate asks again the next time the program connects. Agents that are allowed automatically are allowed again without asking, so use **Block** to keep one out.

## What agents can do

| Area | What it covers | Tools |
|---|---|---|
| Commands | Run a command, read its output while it runs, stop it | `run_command`, `get_operation`, `cancel_operation` |
| Files | List folders, upload and download files | `list_files`, `upload_file`, `download_file` |
| Remote screens | See an RDP or VNC screen, use its mouse and keyboard | `desktop_connect`, `desktop_screenshot`, `desktop_execute_actions`, `desktop_wait`, `desktop_disconnect`, `desktop_list_sessions`, `desktop_get_info` |
| Port forwarding | List, start, stop, create, change, and delete rules | `list_port_forwards`, `port_forward` |
| Hosts and groups | Search, read settings, create, change, and delete | `list_hosts`, `get_host`, `save_host`, `delete_host`, `list_credentials`, `list_groups`, `save_group`, `delete_group` |
| Notes | Read and edit the notes on hosts and groups (read only where **Allow agents to edit these notes** is off) | `get_host`, `save_notes` |
| Snippets | List, create, change, and delete | `list_snippets`, `snippet` |
| Status | Check whether Dolgate is ready | `get_status` |

What works depends on the kind of host:

| Host | Commands and files | Remote screen | Read and change settings |
|---|---|---|---|
| SSH, Warpgate, EC2 (Linux/UNIX) | Yes | No | Yes |
| RDP, VNC | No | Yes | Yes |
| Serial, ECS, Windows EC2 | No | No | Yes |

- **Changes apply to your data right away.** Hosts, groups, port forwards, and snippets that an agent saves or deletes sync to your other devices, just like your own changes. You can restore what was deleted for 90 days from **Logs** > **Changes** in the sidebar.
- **Each command stands alone.** Commands are non-interactive, and a `cd` or `export` in one does not carry over to the next.
- **Transfers work on single files.** Whole folders cannot be transferred, and an existing file is never overwritten.
- **On hosts connected through mosh or an SSM shell**, Dolgate types the command into a terminal, so standard output and errors arrive together and the exit code may be unknown. An SSM shell is what Dolgate falls back to when it cannot open an SSH connection to an EC2 instance.
- **A port forward started by an agent** keeps running until it is stopped or Dolgate quits.

### Remote screens

Agents see the screen of an RDP or VNC host as pictures and use its mouse and keyboard.

- **A screen that an agent opens stays as a tab.** What you are looking at does not change, and you can open the tab to watch. If you already have a tab open for that host, the agent shares it.
- **You come first.** When you click or type on that screen, the agent stops at once and can act again only 3 seconds after you stop.
- An RDP screen that an agent opens is not connected to this computer's folders, sound, microphone or camera. The clipboard is not shared either until you use the screen yourself.
- On a VNC host set to **View only**, agents can only look.
- Windows allows one screen per account, so a session you have open elsewhere may be disconnected.

## Host permissions

In the **Host permissions** tab, decide which groups and hosts agents may connect to. The settings apply to every agent.

| Setting | What happens |
|---|---|
| **Allow** (default) | Agents connect without asking. |
| **Ask each time** | Dolgate asks before each new connection to the host. Once you allow it, Dolgate does not ask again until that connection closes, and other agents can use the connection too. No answer within 5 minutes counts as a refusal. |
| **Block** | The host disappears from the lists agents see, and requests to it are refused. |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./images/mcp-host-permissions-dark.png">
  <img alt="Host permissions tab with the Production group set to Ask each time and one host blocked" src="./images/mcp-host-permissions.png">
</picture>

- A host follows its own setting if it has one, and otherwise the nearest parent group that has one. If there is none, it is **Allow**.
- A connection you allowed stays open even while it is idle. To be asked again, disconnect it in the **Activity** tab.
- Agents cannot change, move, or delete hosts and groups set to **Ask each time** or **Block**.
- The settings sync to your other devices.

Because the default is **Allow**, set groups that need extra care, such as production servers, to **Ask each time** before you register an agent.

## When Dolgate asks you

Agents cannot enter passwords or sign in for you. When one of the following comes up, a Dolgate window comes to the front to ask you, and the agent's request carries on once you answer. If you do not answer within 5 minutes, the request fails.

- a username or password that is missing or was rejected
- a one-time code (OTP) or an approval link
- confirmation of a new host key or RDP server certificate
- a tailnet or AWS sign-in in the browser
- a connection to a host set to **Ask each time**
- a `sudo` password

**sudo** — Dolgate first tries without a password, then with the password it signed in with, and asks you only if neither works. So on hosts where one of those works, an agent can run commands as root without asking you. What you type stays in Dolgate, is remembered only until that connection closes, and is never shown to the agent. On mosh and SSM shell connections, only passwordless `sudo` works.

Everything else happens in the background. While Dolgate connects, a tab for the host appears briefly at the top, but the screen you are on does not change. If the connection fails, that tab stays open and shows why.

## What agents can see

| | |
|---|---|
| **Never shown** | Saved passwords, private keys, passphrases, and certificates. Agents only learn whether one is saved. |
| **Shown** | Host settings (name, address, username, group, tags, environment variables, and so on), port forwards, snippets, file lists, command output, and pictures of remote screens. |

> **Command output and pictures of remote screens go to the agent, and usually to the company that runs its AI model.** Dolgate masks common kinds of secrets first (private key blocks, passwords in URLs, API keys, `password=…`), but pattern matching cannot catch everything. **What is visible in a picture cannot be masked.** **Block** hosts whose contents must not leave your network.

- A host's environment variables and your snippets are shown as they are. If you keep passwords or tokens in them, agents can read those too.
- If you ask an agent to save a host with a new password, the agent sees that password because you typed it there. Enter it in Dolgate instead, or let the agent pick a credential that is already saved.
- The MCP server listens only on this computer (a local socket, or a named pipe on Windows). It cannot be reached over the network.

## Activity and logs

The **Activity** tab shows the latest 200 operations with their status and exit code. You can see a command's output once it has finished, and the values before and after when an agent changed a host, group, port forward, or snippet. You can also stop a running operation there, or disconnect one host or all of them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./images/mcp-activity-dark.png">
  <img alt="Activity tab showing the commands, file transfers and remote screen actions of agents" src="./images/mcp-activity.png">
</picture>

The record stays after a restart, but command output is not kept. On remote screens, only the shortcuts pressed and the number of characters typed are kept, never the text itself or the pictures. You can also find it in **Logs** in the sidebar, under the MCP category. With [history sync](./desktop.md#history-sync) on, these entries sync with the rest of your personal log.

**Turn off** at the top of the MCP screen stops operations in progress and closes every SSH connection and remote screen that agents opened. Port forwards that agents started keep running; stop them in **Port Forwarding** in the sidebar if you no longer need them.

## Limits

| | |
|---|---|
| Command time limit | 60 seconds, or up to 30 minutes if the agent asks for it |
| Command output | up to 64 KB; beyond that, only the first 16 KB and the last 48 KB are kept |
| Connected hosts | 20 (the one idle the longest is closed to make room) |
| Commands at the same time | 3 per host (1 on mosh and SSM shell connections), 10 in total |
| File operations at the same time | 3 in total |

## Troubleshooting

| What you see in the agent | What to do |
|---|---|
| Dolgate's tools are missing | Quit the agent completely and start it again. Check that it shows **Registered** or **Connected** in the **Agent connections** tab. |
| The agent cannot reach Dolgate, or says MCP is off | Open Dolgate and turn MCP on. |
| The agent is waiting for approval | Click **Allow** in the window that asks, or under **Agent access**. |
| The agent says it was blocked | Allow it again under **Agent access**. |
| The agent says Dolgate is signed out or locked | Sign in to Dolgate, or unlock it. |
| The agent says Dolgate could not verify the program | Restart the agent. |

| What you see in Dolgate | What to do |
|---|---|
| **Invalid path** next to an agent | Click **Repair**. This happens after Dolgate was moved or reinstalled elsewhere. |
| **Conflict** next to an agent | Another entry named `dolgate` is in the configuration file. Remove it, click the refresh button, then register again. |
| Registering fails | The reason is shown under the agent's name, for example no write permission or a malformed file. If you cannot fix it, use the **Manual setup**. |
| The bridge executable is missing | Reinstall Dolgate. |
