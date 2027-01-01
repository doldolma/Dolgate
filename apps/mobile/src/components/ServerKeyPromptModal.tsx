import React, { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { PendingServerKeyPromptState } from "../store/useMobileAppStore";
import { useMobilePalette } from "../theme";
import { Modal } from "./Modal";

interface ServerKeyPromptModalProps {
  prompt: PendingServerKeyPromptState | null;
  onAccept: () => void;
  onReject: () => void;
}

/** 물음이 바뀐 뒤 이만큼은 누름을 받지 않는다. */
const ANSWER_GUARD_MS = 500;

export function ServerKeyPromptModal({
  prompt,
  onAccept,
  onReject,
}: ServerKeyPromptModalProps): React.JSX.Element {
  const palette = useMobilePalette();
  const { t: translate } = useTranslation();

  // 여러 서버가 한꺼번에 물으면 창은 그대로 있고 내용만 다음 서버로 바뀐다. 두 번 누른 손가락이 읽지도 않은 키를 받아들이지
  // 않게, 바뀐 직후의 누름은 받지 않는다.
  const changedAt = useRef(0);
  useEffect(() => {
    changedAt.current = Date.now();
  }, [prompt]);
  const answer = (send: () => void) => () => {
    if (Date.now() - changedAt.current >= ANSWER_GUARD_MS) {
      send();
    }
  };

  return (
    <Modal
      animationType="fade"
      transparent
      visible={Boolean(prompt)}
      onRequestClose={answer(onReject)}
    >
      <View
        style={[
          styles.overlay,
          {
            backgroundColor: palette.overlay,
          },
        ]}
      >
        <View
          style={[
            styles.card,
            {
              backgroundColor: palette.surfaceSolid,
              borderColor: palette.border,
            },
          ]}
        >
          <Text style={[styles.title, { color: palette.text }]}>
            {prompt?.status === "mismatch"
              ? translate("serverKey.titleMismatch")
              : translate("serverKey.titleNew")}
          </Text>
          <Text style={[styles.body, { color: palette.mutedText }]}>
            {translate("serverKey.body", { label: prompt?.hostLabel ?? "" })}
          </Text>

          <View
            style={[
              styles.infoBox,
              {
                backgroundColor: palette.surfaceAlt,
                borderColor: palette.border,
              },
            ]}
          >
            <Text style={[styles.label, { color: palette.mutedText }]}>
              {translate("serverKey.targetLabel")}
            </Text>
            <Text style={[styles.value, { color: palette.text }]}>
              {prompt ? `${prompt.info.host}:${prompt.info.port}` : ""}
            </Text>

            <Text style={[styles.label, { color: palette.mutedText }]}>
              {translate("serverKey.algorithmLabel")}
            </Text>
            <Text style={[styles.value, { color: palette.text }]}>
              {prompt?.info.algorithm}
            </Text>

            <Text style={[styles.label, { color: palette.mutedText }]}>
              SHA256 fingerprint
            </Text>
            <Text style={[styles.monoValue, { color: palette.text }]}>
              {prompt?.info.fingerprintSha256}
            </Text>

            {prompt?.existing ? (
              <>
                <Text style={[styles.label, { color: palette.mutedText }]}>
                  {translate("serverKey.existingFingerprintLabel")}
                </Text>
                <Text style={[styles.monoValue, { color: palette.warning }]}>
                  {prompt.existing.fingerprintSha256}
                </Text>
              </>
            ) : null}
          </View>

          <View style={styles.actions}>
            <Pressable
              onPress={answer(onReject)}
              style={[
                styles.secondaryButton,
                {
                  backgroundColor: palette.surfaceAlt,
                  borderColor: palette.border,
                },
              ]}
            >
              <Text style={[styles.buttonText, { color: palette.text }]}>
                {translate("common.cancel")}
              </Text>
            </Pressable>
            <Pressable
              onPress={answer(onAccept)}
              style={[
                styles.primaryButton,
                {
                  backgroundColor: palette.accent,
                },
              ]}
            >
              <Text style={[styles.buttonText, styles.primaryButtonText]}>
                {translate("serverKey.trustAndContinue")}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "center",
    padding: 24,
  },
  card: {
    borderWidth: 1,
    borderRadius: 22,
    padding: 20,
    gap: 12,
  },
  title: {
    fontSize: 20,
    fontWeight: "800",
  },
  body: {
    fontSize: 14,
    lineHeight: 20,
  },
  infoBox: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    gap: 6,
  },
  label: {
    fontSize: 12,
    fontWeight: "700",
    textTransform: "uppercase",
  },
  value: {
    fontSize: 15,
    fontWeight: "600",
  },
  monoValue: {
    fontSize: 13,
    lineHeight: 18,
    fontFamily: "Menlo",
  },
  actions: {
    flexDirection: "row",
    gap: 10,
    marginTop: 6,
  },
  secondaryButton: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: "center",
  },
  primaryButton: {
    flex: 1,
    borderRadius: 14,
    paddingVertical: 14,
    alignItems: "center",
  },
  buttonText: {
    fontSize: 15,
    fontWeight: "800",
  },
  primaryButtonText: {
    color: "#FFFFFF",
  },
});
