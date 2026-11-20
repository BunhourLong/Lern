import { Platform, Pressable, Switch, View } from 'react-native';
import type { Edge } from 'react-native-safe-area-context';
import {
  makeStyles,
  opacity,
  outlineWidth,
  radius,
  spacing,
  touch,
  useTheme,
} from '@theme';
import { Button } from '../../components/Button';
import { ListRow } from '../../components/ListRow';
import { Screen } from '../../components/Screen';
import { Text } from '../../components/Text';
import { useInteraction } from '../../hooks/use-interaction';
import { useT } from '../../i18n';
import type { Language } from '../../i18n';

export type LanguageChoice = Language | 'phone';

type Props = {
  edges?: Edge[];
  language: LanguageChoice;
  onLanguage(choice: LanguageChoice): void;
  appLock: boolean;
  onAppLock(): void;
  onApply?(): void;
  signingOut: boolean;
  signOutFailed: boolean;
  onSignOut(): void;
};

const choices: LanguageChoice[] = ['phone', 'en', 'km'];

export default function SettingsScreen(p: Props) {
  const t = useT();
  const s = useStyles();
  const { colors } = useTheme();
  const interact = useInteraction();
  const labels: Record<LanguageChoice, string> = {
    phone: t('settings.language.phone'),
    en: t('debug.language.en'),
    km: t('debug.language.km'),
  };

  return (
    <Screen scroll edges={p.edges}>
      <View style={s.list}>
        <Text role="title">{t('tab.account')}</Text>
        <View
          // VoiceOver needs the individual radios to remain focusable.
          accessible={Platform.OS === 'android'}
          accessibilityRole="radiogroup"
          accessibilityLabel={t('settings.language')}
          style={s.section}
        >
          <Text role="bodyStrong" importantForAccessibility="no">
            {t('settings.language')}
          </Text>
          {choices.map(choice => {
            const checked = p.language === choice;
            return (
              <Pressable
                key={choice}
                accessibilityRole="radio"
                accessibilityLabel={labels[choice]}
                accessibilityState={{ checked }}
                onPress={() => {
                  if (interact()) p.onLanguage(choice);
                }}
                style={({ pressed }) => [
                  s.choice,
                  checked && s.checked,
                  pressed && s.pressed,
                ]}
              >
                <Text
                  role="bodyStrong"
                  tone={checked ? 'primary' : 'default'}
                  style={s.label}
                >
                  {labels[choice]}
                </Text>
                {checked && (
                  <Text tone="primary" importantForAccessibility="no">
                    ✓
                  </Text>
                )}
              </Pressable>
            );
          })}
        </View>
        <ListRow
          title={t('settings.appearance')}
          value={t('settings.appearance.system')}
        />
        <Pressable
          accessibilityRole="switch"
          accessibilityLabel={t('settings.appLock')}
          accessibilityState={{ checked: p.appLock }}
          onPress={() => {
            if (interact()) p.onAppLock();
          }}
          style={({ pressed }) => [s.lockRow, pressed && s.pressed]}
        >
          <Text role="bodyStrong" importantForAccessibility="no" style={s.label}>
            {t('settings.appLock')}
          </Text>
          {/* Visual only: the whole row is the control, so the switch takes no touches or focus */}
          <View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            <Switch
              value={p.appLock}
              trackColor={{ false: colors.border, true: colors.primary }}
              ios_backgroundColor={colors.border}
              thumbColor={colors.onPrimary}
            />
          </View>
        </Pressable>
        {p.onApply && (
          <Button label={t('driverApply.title')} onPress={p.onApply} />
        )}
        <Button
          label={t('settings.signOut')}
          variant="secondary"
          loading={p.signingOut}
          onPress={p.onSignOut}
        />
        {p.signOutFailed && (
          <Text tone="danger" accessibilityLiveRegion="polite">
            {t('auth.error')}
          </Text>
        )}
      </View>
    </Screen>
  );
}

const useStyles = makeStyles(t => ({
  list: { gap: spacing.md },
  section: { gap: spacing.sm },
  choice: {
    minHeight: touch.min,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    padding: spacing.md,
    borderWidth: outlineWidth,
    borderRadius: radius.md,
    borderColor: t.colors.border,
    backgroundColor: t.colors.surface,
  },
  checked: { borderColor: t.colors.primary },
  pressed: { opacity: opacity.pressed },
  label: { flexShrink: 1 },
  lockRow: {
    minHeight: touch.min,
    paddingHorizontal: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
}));
