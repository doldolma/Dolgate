import { Fragment, type RefObject } from "react";
import { isHostEnvName, type HostEnvVar } from "@shared";
import { Button, Input } from "../ui";
import { useTranslation } from 'react-i18next';

interface EnvironmentVariablesEditorProps {
  variables: HostEnvVar[];
  onChange: (variables: HostEnvVar[]) => void;
  disabled?: boolean;
  /** 값만 있고 이름이 빈 줄도 틀렸다고 보인다 — 아직 치는 중일 수 있어 저장을 막은 뒤에만 켠다. */
  showBlankNames?: boolean;
  /** 틀린 까닭을 적은 자리. 저장이 막혔을 때 그리로 옮겨 보인다. */
  reasonRef?: RefObject<HTMLParagraphElement | null>;
}

// 연결 시 셸에 주입할 환경변수(KEY=VALUE) 행 편집기. 셸이 받지 못하는 이름은 그 줄 아래에 알린다 — 말없이 두면 저장할 때 사라진다.
export function EnvironmentVariablesEditor({
  variables,
  onChange,
  disabled = false,
  showBlankNames = false,
  reasonRef,
}: EnvironmentVariablesEditorProps) {
  const { t: translate } = useTranslation();
  const isWrong = ({ key, value }: HostEnvVar) =>
    key.trim() ? !isHostEnvName(key) : showBlankNames && value !== "";
  const firstWrong = variables.findIndex(isWrong);

  function updateAt(index: number, patch: Partial<HostEnvVar>): void {
    onChange(
      variables.map((variable, current) =>
        current === index ? { ...variable, ...patch } : variable,
      ),
    );
  }

  function removeAt(index: number): void {
    onChange(variables.filter((_, current) => current !== index));
  }

  function addRow(): void {
    onChange([...variables, { key: "", value: "" }]);
  }

  return (
    <div className="grid gap-[0.55rem]">
      {variables.map((variable, index) => (
        <Fragment key={index}>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] items-center gap-[0.55rem]">
            <Input
              aria-label={translate('envEditor.nameAria')}
              aria-invalid={isWrong(variable) || undefined}
              placeholder="KEY"
              value={variable.key}
              disabled={disabled}
              onChange={(event) => updateAt(index, { key: event.target.value })}
            />
            <Input
              aria-label={translate('envEditor.valueAria')}
              placeholder="VALUE"
              value={variable.value}
              disabled={disabled}
              onChange={(event) => updateAt(index, { value: event.target.value })}
            />
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={() => removeAt(index)}
              aria-label={translate('envEditor.deleteAria')}
            >
              {translate('common.delete')}
            </Button>
          </div>
          {isWrong(variable) ? (
            <p
              ref={index === firstWrong ? reasonRef : undefined}
              role="alert"
              className="m-0 text-[0.85rem] text-[var(--danger-text)]"
            >
              {translate('envEditor.invalidName')}
            </p>
          ) : null}
        </Fragment>
      ))}
      <div>
        <Button
          type="button"
          variant="secondary"
          disabled={disabled}
          onClick={addRow}
        >
          {translate('envEditor.addVariable')}
        </Button>
      </div>
    </div>
  );
}
