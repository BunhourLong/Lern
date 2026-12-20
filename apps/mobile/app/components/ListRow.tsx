import { Pressable, StyleSheet, Text as NativeText, View } from 'react-native';
import { makeStyles, opacity, spacing, touch, type } from '@theme';
import { useInteraction } from '../hooks/use-interaction';
import { Text } from './Text';

export function ListRow({
  title,
  subtitle,
  value,
  chevron,
  onPress,
}: {
  title: string;
  subtitle?: string;
  value?: string;
  chevron?: boolean;
  onPress?(): void;
}) {
  const styles = useStyles();
  const interact = useInteraction();
  const content = (
    <>
      <View style={[styles.details, chevron && styles.detailsBeside]}>
        <Text role="bodyStrong">{title}</Text>
        {subtitle ? (
          <Text role="caption" tone="muted">
            {subtitle}
          </Text>
        ) : null}
      </View>
      {value ? <NativeText style={styles.value}>{value}</NativeText> : null}
      {chevron ? (
        <NativeText
          accessibilityElementsHidden
          importantForAccessibility="no"
          style={styles.chevron}
        >
          ›
        </NativeText>
      ) : null}
    </>
  );

  return onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[title, subtitle, value].filter(Boolean).join(', ')}
      onPress={() => {
        if (interact()) onPress();
      }}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      {content}
    </Pressable>
  ) : (
    <View accessible style={styles.row}>
      {content}
    </View>
  );
}

const useStyles = makeStyles(t => ({
  row: {
    minHeight: touch.min,
    minWidth: touch.min,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: t.colors.border,
  },
  pressed: { opacity: opacity.pressed },
  details: { flexGrow: 1, flexShrink: 1, flexBasis: 'auto', gap: spacing.xs },
  // With a chevron the title shrinks and wraps beside it instead of pushing it to a new line.
  detailsBeside: { flexBasis: 0 },
  value: {
    ...type.body,
    color: t.colors.textMuted,
    flexShrink: 1,
    marginLeft: 'auto',
    textAlign: 'right',
  },
  chevron: { ...type.body, color: t.colors.textMuted, flexShrink: 0 },
}));
