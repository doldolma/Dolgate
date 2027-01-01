// RDP·VNC 호스트를 만들고 고친다.
//
// SSH 폼과 화면을 나눈 이유는 필드가 겹치지 않아서다 — 인증 방식·키·점프 대신 화질·보기
// 전용·공유가 온다. 한 화면에 넣으면 대부분 숨어 있는 칸이 되어, 어느 종류를 고치는 중인지
// 읽기 어려워진다.

import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Alert,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useNavigation, useRoute } from "@react-navigation/native";
import type { NavigationProp, RouteProp } from "@react-navigation/native";
import {
  collectGroupPaths,
  isRdpHostRecord,
  isVncHostRecord,
} from "@dolssh/shared-core";
import type { VncImageQuality } from "@dolssh/shared-core";
import {
  ChipField,
  FieldRow,
  HostKindField,
  type HostFormKind,
} from "../components/HostFormFields";
import Ionicons from "react-native-vector-icons/Ionicons";
import { CredentialSection } from "../components/CredentialSection";
import { FormScrollView } from "../components/FormScrollView";
import { ListPickerModal } from "../components/ListPickerModal";
import { SettingsGroup, SettingsRow } from "../components/SettingsList";
import type { RootStackParamList } from "../navigation/RootNavigator";
import {
  MISSING_FIELD_MESSAGES,
  useHostCredential,
  withLinkedCredential,
} from "../lib/host-credential";
import { useScreenPadding } from "../lib/screen-layout";
import { useDiscardGuard } from "../lib/use-discard-guard";
import { useMobileAppStore } from "../store/useMobileAppStore";
import { useVaults, vaults } from "../store/vaults";
import { useMobilePalette } from "../theme";

const DEFAULT_PORTS: Record<"rdp" | "vnc", number> = { rdp: 3389, vnc: 5900 };
/** 색 깊이 선택지. 32가 기본이고 16은 느린 회선에서 쓴다. */
const COLOR_DEPTHS = [32, 16] as const;

const QUALITY_OPTIONS: VncImageQuality[] = ["fast", "balanced", "lossless"];

interface RemoteDesktopHostFormScreenProps {
  /** 만드는 중일 때의 종류. 고치는 중이면 null 이다(종류는 못 바꾼다). */
  createKind: HostFormKind | null;
  onCreateKindChange: (next: HostFormKind) => void;
}

const listPersonal = () => {
  const { hosts, groups, tailnets, awsProfiles } = vaults.personal;
  return { hosts: hosts.list(), groups: groups.list(), tailnets: tailnets.list(), awsProfiles: awsProfiles.list() };
};

export function RemoteDesktopHostFormScreen({
  createKind,
  onCreateKindChange,
}: RemoteDesktopHostFormScreenProps): React.JSX.Element {
  const { t: translate } = useTranslation();
  const palette = useMobilePalette();
  const screenPadding = useScreenPadding({ includeSafeTop: false });
  const navigation = useNavigation<NavigationProp<RootStackParamList>>();
  const route = useRoute<RouteProp<RootStackParamList, "HostForm">>();
  const hostId = route.params?.hostId;
  const { hosts, groups, tailnets, awsProfiles } = useVaults(listPersonal);
  const saveRemoteDesktopHost = useMobileAppStore(
    state => state.saveRemoteDesktopHost,
  );

  // 폼을 열었을 때의 호스트. 저장할 때 이것과 다른 칸만 고친 것으로 본다(SSH 폼과 같다).
  // 인증 정보만은 편집 화면이 바로 저장하므로, 돌아올 때 함께 옮긴다.
  const [existing, setExisting] = useState(() => {
    const found = hosts.find(host => host.id === hostId);
    return found && (isRdpHostRecord(found) || isVncHostRecord(found))
      ? found
      : null;
  });

  const kind: "rdp" | "vnc" =
    existing?.kind ?? (createKind === "vnc" ? "vnc" : "rdp");
  const vnc = existing && isVncHostRecord(existing) ? existing : null;
  const rdp = existing && isRdpHostRecord(existing) ? existing : null;
  // RDP 는 계정이 호스트 레코드가 아니라 인증 정보에 있다.
  const credential = useHostCredential(existing?.secretRef, { kind });

  // 편집 화면에서 저장하고 돌아왔다.
  const { editedCredential } = route.params ?? {};
  useEffect(() => {
    if (!editedCredential) {
      return;
    }
    setExisting((opened) => opened && withLinkedCredential(opened));
    credential.select(editedCredential.secretRef);
    // 고르는 함수는 그릴 때마다 새것이라, 돌아온 것이 바뀔 때만 본다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editedCredential]);

  const [label, setLabel] = useState(existing?.label ?? "");
  const [hostname, setHostname] = useState(existing?.hostname ?? "");
  /**
   * 포트는 **손대기 전에는 종류를 따라간다.**
   *
   * state 초기값으로 굳히면 RDP 를 골랐다가 VNC 로 바꿀 때 3389 가 그대로 남는다 — 화면을
   * 다시 마운트하지 않으므로(같은 컴포넌트다) 초기값 계산이 다시 돌지 않는다. 그렇게 저장된
   * VNC 호스트는 연결이 거부된다.
   */
  const [portOverride, setPortOverride] = useState<string | null>(null);
  /**
   * RDP 고급 항목. **전부 동기화되는 호스트 값**이라 여기서 고치면 데스크톱에도 적용된다.
   *
   * 기본값은 데스크톱 연결 경로가 읽는 것과 같게 맞춘다 — 소리·클립보드는 없으면 켜짐,
   * 나머지는 없으면 꺼짐, 색 깊이는 없으면 32다.
   */
  const [adminSession, setAdminSession] = useState(rdp?.adminSession === true);
  const [colorDepth, setColorDepth] = useState<16 | 32>(
    rdp?.colorDepth === 16 ? 16 : 32,
  );
  const [audioEnabled, setAudioEnabled] = useState(rdp?.audioEnabled !== false);
  const [clipboardEnabled, setClipboardEnabled] = useState(
    rdp?.clipboardEnabled !== false,
  );
  // 태그는 SSH 폼과 같은 값이다 — 데스크톱에서 붙여 둔 것을 모바일이 보존만 하고 있었다.
  const [tags, setTags] = useState<string[]>(existing?.tags ?? []);
  const [tagDraft, setTagDraft] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // 접어 둔 채로도 기본과 다른 것이 있는지는 보여야 한다 — 안 그러면 열어 봐야만 알 수 있다.
  const advancedSummary = [
    tags.length > 0
      ? translate("hostForm.tags.count", { count: tags.length })
      : null,
    adminSession ? translate("hostForm.rd.adminSession") : null,
    audioEnabled ? null : translate("hostForm.rd.audioOff"),
    clipboardEnabled ? null : translate("hostForm.rd.clipboardOff"),
    colorDepth === 16 ? translate("hostForm.rd.colorDepthValue.16") : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const savedPort = String(existing?.port ?? DEFAULT_PORTS[kind]);
  const portDraft = portOverride ?? savedPort;
  const setPortDraft = (next: string): void => setPortOverride(next);
  // 그룹을 보다가 들어왔으면 그 그룹에 만든다(SSH 폼과 같다) — 무시하면 최상위에 생기고,
  // 사용자는 폼에서 "그룹 없음" 을 보고 직접 다시 골라야 한다.
  const [groupName, setGroupName] = useState(
    existing?.groupName ?? route.params?.defaultGroupPath ?? "",
  );
  // 없거나 null 이면 공유(true), 화질은 무손실이다 — VncHostRecord 가 그렇게 규정한다.
  // `=== true` / `?? "balanced"` 로 읽으면 데스크톱에서 만든 호스트를 열자마자 값이 뒤집힌
  // 것으로 보이고, 저장하면 그 뒤집힌 값이 모든 기기로 퍼진다.
  const [shared, setShared] = useState(vnc?.shared !== false);
  const [viewOnly, setViewOnly] = useState(vnc?.viewOnly === true);
  const [imageQuality, setImageQuality] = useState<VncImageQuality>(
    vnc?.imageQuality ?? "lossless",
  );
  const [tailnetId, setTailnetId] = useState<string | null>(
    existing?.tailnetId ?? null,
  );
  const [picker, setPicker] = useState<"group" | "tailnet" | null>(null);
  const [saving, setSaving] = useState(false);

  const port = Number.parseInt(portDraft, 10);
  const validationMessage = (() => {
    if (!label.trim()) {
      return translate("hostForm.validation.name");
    }
    if (!hostname.trim()) {
      return translate("hostForm.validation.host");
    }
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      return translate("hostForm.validation.port");
    }
    // RDP 는 계정과 비밀번호가 **둘 다 있어야** 연결이 시작된다 — 폰은 접속하며 물을 수 없다. 비운 채 저장하면 저장은 되는데
    // 접속만 안 되는 호스트가 생긴다.
    return credential.missingField
      ? translate(MISSING_FIELD_MESSAGES[credential.missingField])
      : null;
  })();
  const canSave = !saving && !validationMessage;
  const selectedTailnet = tailnets.find(item => item.id === tailnetId) ?? null;
  // 프로파일 이름은 id 로 지금 이름을 찾는다 — 이름은 사용자가 바꿀 수 있어서, 저장된 이름만
  // 믿으면 바꾼 뒤에는 없는 프로파일처럼 보인다. 못 찾으면 저장된 이름을 쓴다(접속 경로도 같은
  // 순서로 판단한다).
  const awsSsmSummary = useMemo(() => {
    const target = existing && isRdpHostRecord(existing) ? existing.awsSsm : null;
    if (!target) {
      return null;
    }
    const profileName =
      awsProfiles.find(
        profile => target.profileId && profile.id === target.profileId,
      )?.name ?? target.profileName;
    return [target.instanceId, target.region, profileName]
      .filter(Boolean)
      .join(" · ");
  }, [awsProfiles, existing]);

  // 저장할 것과, 고쳤는지 견줄 것을 같은 묶음에서 꺼낸다. 고쳤는지를 따로 나열하던 때는 고급 설정과 태그가 빠져서, 고치고 나가면
  // 묻지 않고 버려졌다.
  const edited = {
    common: { label, hostname, groupName, tags, tailnetId },
    rdp: { adminSession, colorDepth, audioEnabled, clipboardEnabled },
    vnc: { shared, viewOnly, imageQuality },
    // 종류를 바꾸면 기본 포트가 따라 바뀐다. 손댄 것이 아니다.
    port: portDraft === savedPort ? null : portDraft,
    credential: credential.isDirty,
  };
  const [untouched] = useState(() => JSON.stringify(edited));
  const isDirty = JSON.stringify(edited) !== untouched;

  const leaveSaved = useDiscardGuard(isDirty);

  const handleSave = async (): Promise<void> => {
    if (!canSave) {
      return;
    }
    setSaving(true);
    try {
      await saveRemoteDesktopHost({
        hostId,
        kind,
        ...edited.common,
        port,
        groupName: groupName.trim() ? groupName : null,
        ...credential.changes,
        // 마이크·카메라는 **보내지 않는다.** 폰이 붙이지 않는 설정이라 폼에도 없고,
        // 저장부는 생략을 보존으로 읽으므로 데스크톱에서 켜 둔 값이 그대로 남는다
        // (`useAllMonitors` 도 같은 방식이다).
        ...edited[kind],
      }, existing ?? undefined);
      leaveSaved();
      navigation.goBack();
    } catch (error) {
      Alert.alert(
        translate(hostId ? "hostForm.editFailedTitle" : "hostForm.addFailedTitle"),
        error instanceof Error && error.message.trim()
          ? error.message
          : translate("hostForm.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <FormScrollView
        contentContainerStyle={[
          styles.content,
          {
            paddingLeft: screenPadding.paddingLeft,
            paddingRight: screenPadding.paddingRight,
            paddingBottom: screenPadding.paddingBottom + 24,
          },
        ]}
      >
        {createKind ? (
          <HostKindField
            kind={createKind}
            onChange={(next) => {
              if (next !== "ssh") {
                credential.selectFor({ kind: next });
              }
              onCreateKindChange(next);
            }}
            label={translate("hostForm.kindSection")}
          />
        ) : null}

        <SettingsGroup
          header={translate(
            kind === "vnc" ? "hostForm.rd.vncSection" : "hostForm.rd.rdpSection",
          )}
        >
          <FieldRow
            label={translate("hostForm.fields.name")}
            value={label}
            placeholder={translate("hostForm.namePlaceholder")}
            onChangeText={setLabel}
            autoCapitalize="sentences"
          />
          <FieldRow
            label={translate("hostForm.fields.host")}
            value={hostname}
            placeholder={translate("hostForm.hostPlaceholder")}
            onChangeText={setHostname}
          />
          <FieldRow
            label={translate("hostForm.fields.port")}
            value={portDraft}
            placeholder={String(DEFAULT_PORTS[kind])}
            onChangeText={setPortDraft}
            keyboardType="number-pad"
          />
          <SettingsRow
            icon="folder-outline"
            label={translate("hostForm.fields.group")}
            value={groupName || translate("hostForm.group.none")}
            chevron
            onPress={() => setPicker("group")}
          />
          {/* SSM 을 거치는지는 주소만 봐서는 알 수 없다 — 사설 IP 가 그대로 적혀 있어서 직접
              붙는 것처럼 보이는데 실제로는 포트 포워딩을 거친다(데스크톱 상세 패널과 같은 행).
              AWS 가져오기가 만든 값이라 기기에서 고칠 것이 아니므로 읽기 전용으로 둔다. */}
          {awsSsmSummary ? (
            <SettingsRow
              icon="cloud-outline"
              label={translate("hostForm.rd.awsSsm")}
              value={awsSsmSummary}
            />
          ) : null}
        </SettingsGroup>

        <CredentialSection
          use={{ kind }}
          credential={credential}
          hostId={hostId}
          passwordPlaceholder={translate(
            kind === "rdp"
              ? "credentialEdit.passwordPlaceholder"
              : "hostForm.passwordPlaceholder",
          )}
        />

        {kind === "vnc" ? (
          <SettingsGroup
            header={translate("hostForm.rd.vncOptions")}
            footer={translate("hostForm.rd.vncOptionsHint")}
          >
            <SettingsRow
              icon="eye-outline"
              label={translate("hostForm.rd.viewOnly")}
              toggle={{ value: viewOnly, onValueChange: setViewOnly }}
            />
            <SettingsRow
              icon="people-outline"
              label={translate("hostForm.rd.shared")}
              toggle={{ value: shared, onValueChange: setShared }}
            />
            {QUALITY_OPTIONS.map(option => (
              <SettingsRow
                key={option}
                label={translate(`hostForm.rd.quality.${option}`)}
                check={imageQuality === option}
                onPress={() => setImageQuality(option)}
              />
            ))}
          </SettingsGroup>
        ) : null}

        {kind === "rdp" ? (
          <>
            {/* 고급 — 평소에는 접어 둔다. SSH 폼과 같은 모양이다(HostFormScreen). 대부분의
                사람이 쓰는 것(이름·주소·계정·비밀번호)이 안 쓰는 항목들 사이에 묻히면 안 된다. */}
            <Pressable
              onPress={() => setAdvancedOpen(open => !open)}
              accessibilityRole="button"
              accessibilityLabel={translate("hostForm.advancedSection")}
              accessibilityState={{ expanded: advancedOpen }}
              style={styles.advancedHeader}
            >
              <Text style={[styles.advancedTitle, { color: palette.text }]}>
                {translate("hostForm.advancedSection")}
              </Text>
              <Ionicons
                name={advancedOpen ? "chevron-down" : "chevron-forward"}
                size={15}
                color={palette.tabInactive}
              />
              <View style={styles.advancedSpacer} />
              {!advancedOpen && advancedSummary ? (
                <Text
                  numberOfLines={1}
                  style={[styles.advancedSummary, { color: palette.mutedText }]}
                >
                  {advancedSummary}
                </Text>
              ) : null}
            </Pressable>

            {advancedOpen ? (
              <>
                <SettingsGroup>
                  <ChipField
                    label={translate("hostForm.tags.header")}
                    chips={tags.map(tag => ({ id: tag, text: tag }))}
                    removeLabel={chip =>
                      translate("hostForm.tags.remove", { tag: chip.text })
                    }
                    onRemove={tag =>
                      setTags(current => current.filter(item => item !== tag))
                    }
                    input={{
                      value: tagDraft,
                      label: translate("hostForm.tags.add"),
                      placeholder: translate("hostForm.tags.placeholder"),
                      onChangeText: setTagDraft,
                      onSubmit: () => {
                        const next = tagDraft.trim();
                        if (!next || tags.includes(next)) {
                          setTagDraft("");
                          return;
                        }
                        setTags(current => [...current, next]);
                        setTagDraft("");
                      },
                    }}
                  />
                </SettingsGroup>

                <SettingsGroup footer={translate("hostForm.rd.sessionHint")}>
                  <SettingsRow
                    icon="shield-outline"
                    label={translate("hostForm.rd.adminSession")}
                    toggle={{ value: adminSession, onValueChange: setAdminSession }}
                  />
                  <SettingsRow
                    icon="volume-medium-outline"
                    label={translate("hostForm.rd.audio")}
                    toggle={{ value: audioEnabled, onValueChange: setAudioEnabled }}
                  />
                  <SettingsRow
                    icon="clipboard-outline"
                    label={translate("hostForm.rd.clipboard")}
                    toggle={{
                      value: clipboardEnabled,
                      onValueChange: setClipboardEnabled,
                    }}
                  />
                </SettingsGroup>

                {/* 고르는 방식은 같은 화면의 VNC 화질과 같게 둔다 — 값이 둘뿐이라도 한 화면에서
                    고르는 방법이 두 가지면 어느 것이 지금 값인지 읽는 규칙이 달라진다. */}
                <SettingsGroup header={translate("hostForm.rd.colorDepth")}>
                  {COLOR_DEPTHS.map(option => (
                    <SettingsRow
                      key={option}
                      label={translate(`hostForm.rd.colorDepthValue.${option}`)}
                      check={colorDepth === option}
                      onPress={() => setColorDepth(option)}
                    />
                  ))}
                </SettingsGroup>
              </>
            ) : null}
          </>
        ) : null}

        <SettingsGroup footer={translate("hostForm.tailnet.hint")}>
          <SettingsRow
            icon="globe-outline"
            label={translate("hostForm.tailnet.label")}
            value={selectedTailnet?.label ?? translate("hostForm.tailnet.none")}
            chevron
            onPress={() => setPicker("tailnet")}
          />
        </SettingsGroup>

        {validationMessage && (label || hostname) ? (
          <Text style={[styles.error, { color: palette.danger }]}>
            {validationMessage}
          </Text>
        ) : null}

        <Pressable
          disabled={!canSave}
          onPress={() => void handleSave()}
          style={[
            styles.saveButton,
            { backgroundColor: palette.accent, opacity: canSave ? 1 : 0.55 },
          ]}
        >
          <Text style={styles.saveText}>
            {saving
              ? translate("hostForm.saving")
              : hostId
                ? translate("hostForm.saveChanges")
                : translate("hostForm.addHost")}
          </Text>
        </Pressable>
      </FormScrollView>

      <ListPickerModal
        visible={picker === "group"}
        title={translate("hostForm.fields.group")}
        items={collectGroupPaths(groups, hosts).map(path => ({
          id: path,
          label: path,
        }))}
        selectedIds={groupName ? [groupName] : []}
        searchPlaceholder={translate("hostForm.group.search")}
        emptyText={translate("hostForm.group.empty")}
        noneLabel={translate("hostForm.group.none")}
        onSelect={id => {
          setGroupName(id ?? "");
          setPicker(null);
        }}
        onClose={() => setPicker(null)}
      />
      <ListPickerModal
        visible={picker === "tailnet"}
        title={translate("hostForm.tailnet.label")}
        items={tailnets.map(item => ({ id: item.id, label: item.label }))}
        selectedIds={tailnetId ? [tailnetId] : []}
        searchPlaceholder={translate("hostForm.tailnet.search")}
        emptyText={translate("hostForm.tailnet.empty")}
        noneLabel={translate("hostForm.tailnet.none")}
        onSelect={id => {
          setTailnetId(id);
          setPicker(null);
        }}
        onClose={() => setPicker(null)}
      />
    </>
  );
}

const styles = StyleSheet.create({
  // SSH 폼(HostFormScreen)의 고급 머리글과 같은 값이다 — 두 폼이 다르게 보이면 같은 구획인
  // 줄을 모른다.
  advancedHeader: {
    minHeight: 34,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 4,
  },
  advancedTitle: {
    fontSize: 20,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  advancedSpacer: { flex: 1 },
  advancedSummary: {
    fontSize: 13,
    flexShrink: 1,
    textAlign: "right",
  },
  content: { gap: 16, paddingTop: 12 },
  error: { fontSize: 13, paddingHorizontal: 4 },
  saveButton: {
    borderRadius: 18,
    paddingVertical: 15,
    alignItems: "center",
  },
  saveText: { color: "#FFFFFF", fontSize: 16, fontWeight: "700" },
});
