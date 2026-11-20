import { useRef, useState } from 'react';
import { Alert } from 'react-native';
import type { Edge } from 'react-native-safe-area-context';
import { useStore } from 'zustand';
import type { Core } from '../../boot/core';
import { useT } from '../../i18n';
import SettingsScreen, { type LanguageChoice } from './SettingsScreen';

export type SettingsActions = {
  language: Core['stores']['language'];
  security: Core['stores']['security'];
  signOut: Core['signOut'];
  onEnroll(): void;
  onDisableLock(): void;
};

type Props = SettingsActions & {
  edges?: Edge[];
  onApply?(): void;
};

export default function SettingsContainer({
  edges,
  language,
  security,
  signOut,
  onEnroll,
  onDisableLock,
  onApply,
}: Props) {
  const t = useT();
  const override = useStore(language, state => state.override);
  const appLock = useStore(security, state => state.enabled);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const pending = useRef(false);

  // The store is the only source of the switch: enrolling or turning off happens on the PIN screens
  const toggleAppLock = () => (appLock ? onDisableLock() : onEnroll());
  const chooseLanguage = (choice: LanguageChoice) =>
    language.getState().setOverride(choice === 'phone' ? null : choice);
  async function confirmSignOut() {
    if (pending.current) return;
    pending.current = true;
    setSigningOut(true);
    setSignOutFailed(false);
    try {
      await signOut();
    } catch {
      setSignOutFailed(true);
    } finally {
      pending.current = false;
      setSigningOut(false);
    }
  }
  const askSignOut = () => {
    Alert.alert(t('settings.signOut.confirm'), undefined, [
      { text: t('pin.cancel'), style: 'cancel' },
      {
        text: t('settings.signOut'),
        style: 'destructive',
        onPress: confirmSignOut,
      },
    ]);
  };

  return (
    <SettingsScreen
      edges={edges}
      language={override ?? 'phone'}
      onLanguage={chooseLanguage}
      appLock={appLock}
      onAppLock={toggleAppLock}
      onApply={onApply}
      signingOut={signingOut}
      signOutFailed={signOutFailed}
      onSignOut={askSignOut}
    />
  );
}
