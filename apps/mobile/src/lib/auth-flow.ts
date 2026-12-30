import { t } from "../i18n";
export function getAuthCallbackStateErrorMessage(
  expectedState: string | null,
  actualState: string | null | undefined,
): string | null {
  if (!expectedState) {
    return t("authFlow.requestMissing");
  }
  if (!actualState) {
    return t("authFlow.stateMissing");
  }
  if (actualState !== expectedState) {
    return t("authFlow.stateMismatch");
  }
  return null;
}
