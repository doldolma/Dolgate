import type { SnippetDraft, SnippetRecord } from "../../models";
import { compareText } from "../../text-compare";
import { newId } from "../ids";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import type { Hosts } from "./hosts";
import { created, given, RecordList, trimmed } from "./record-list";

function snippetFields(draft: SnippetDraft) {
  const label = draft.label.trim();
  if (!label) {
    throw new Error("Snippet label is required");
  }
  if (!draft.command.trim()) {
    throw new Error("Snippet command is required");
  }
  return { label, command: draft.command, keyword: trimmed(draft.keyword) };
}

export class Snippets extends RecordList<SnippetRecord> {
  constructor(
    vault: Vault,
    private readonly hosts: Hosts,
  ) {
    super(vault, "snippets");
  }

  protected show(record: JsonObject): SnippetRecord | null {
    return typeof record.label === "string" && typeof record.command === "string"
      ? ({ ...record, keyword: trimmed(record.keyword as string | null) } as unknown as SnippetRecord)
      : null;
  }

  protected compare(left: SnippetRecord, right: SnippetRecord): number {
    return compareText(left.label, right.label) || compareText(left.id, right.id);
  }

  /** 지운다. 시작 명령으로 쓰던 호스트에서도 뺀다. */
  removeMany(ids: readonly string[]): void {
    this.vault.batch(() => {
      super.removeMany(ids);
      ids.forEach((id) => this.hosts.clearStartupSnippet(id));
    });
  }

  create(draft: SnippetDraft): SnippetRecord {
    const id = newId();
    return this.add(id, { id, ...snippetFields(draft), ...created() });
  }

  update(id: string, draft: SnippetDraft, opened?: SnippetDraft): SnippetRecord {
    const current = this.require(id, "Snippet");
    return this.edit(id, opened ?? current, given(snippetFields(draft), draft, opened));
  }
}
