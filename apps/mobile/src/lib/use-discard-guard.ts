import { useCallback, useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NavigationProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import type { RootStackParamList } from '../navigation/RootNavigator';

/**
 * 저장하지 않은 것이 있으면 나가기 전에 묻는다. 돌려준 함수를 부른 뒤로는 묻지 않는다 — 저장하고 스스로 닫을 때 쓴다.
 *
 * 헤더의 닫기와 아래로 쓸어내리는 제스처가 같은 곳을 지난다. 한쪽만 확인을 받으면 어느 쪽으로 나갔는지에 따라 입력이 조용히 사라진다.
 */
export function useDiscardGuard(isDirty: boolean): () => void {
  const { t: translate } = useTranslation();
  const navigation = useNavigation<NavigationProp<RootStackParamList>>();
  const isSaved = useRef(false);

  useEffect(() => {
    return navigation.addListener('beforeRemove', event => {
      if (isSaved.current || !isDirty) {
        return;
      }
      event.preventDefault();
      Alert.alert(translate('hostForm.discardTitle'), translate('hostForm.discardBody'), [
        { text: translate('hostForm.keepEditing'), style: 'cancel' },
        {
          text: translate('hostForm.discardConfirm'),
          style: 'destructive',
          onPress: () => navigation.dispatch(event.data.action),
        },
      ]);
    });
  }, [isDirty, navigation, translate]);

  return useCallback(() => {
    isSaved.current = true;
  }, []);
}
