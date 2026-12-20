import { Pressable, View } from 'react-native';
import { makeStyles, opacity, spacing, touch, type } from '@theme';
import { Button } from '../../../components/Button';
import { Text } from '../../../components/Text';
import { TextField } from '../../../components/TextField';
import { useInteraction } from '../../../hooks/use-interaction';
import { useT } from '../../../i18n';

export type RatingState =
  | {
      status: 'form';
      stars: number;
      comment: string;
      sending: boolean;
      error?: 'sync.offline' | 'receipt.rating.error';
    }
  | { status: 'saved'; stars: number }
  | { status: 'alreadyRated' | 'closed' };

const stars = [1, 2, 3, 4, 5];

export function ReceiptRating({
  state,
  onChooseStars,
  onChangeComment,
  onSubmit,
}: {
  state: RatingState;
  onChooseStars(stars: number): void;
  onChangeComment(comment: string): void;
  onSubmit(): void;
}) {
  const t = useT();
  const s = useStyles();
  const interact = useInteraction();

  if (state.status !== 'form' && state.status !== 'saved') {
    return (
      <View style={s.section}>
        <Text accessibilityLiveRegion="polite">
          {t(`receipt.rating.${state.status}`)}
        </Text>
      </View>
    );
  }

  const form = state.status === 'form' ? state : undefined;
  const ratingLabel = t('receipt.rating.label');
  const starCount = state.stars;
  const starValue = starCount
    ? t('receipt.rating.stars', { stars: starCount })
    : t('receipt.rating.none');
  return (
    <View style={s.section}>
      {form ? (
        <Text
          role="bodyStrong"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {ratingLabel}
        </Text>
      ) : (
        <Text accessibilityLiveRegion="polite">
          {t('receipt.rating.thanks')}
        </Text>
      )}
      <View
        accessible
        accessibilityRole={form ? 'adjustable' : undefined}
        accessibilityLabel={
          form ? ratingLabel : t('receipt.rating.yours', { rating: starValue })
        }
        accessibilityValue={
          form ? { min: 1, max: 5, now: starCount, text: starValue } : undefined
        }
        accessibilityActions={
          form ? [{ name: 'increment' }, { name: 'decrement' }] : undefined
        }
        accessibilityState={form ? { disabled: form.sending } : undefined}
        onAccessibilityAction={
          form
            ? ({ nativeEvent: { actionName } }) => {
                if (form.sending || !interact()) return;
                if (actionName === 'increment')
                  onChooseStars(Math.min(5, starCount + 1));
                if (actionName === 'decrement' && starCount > 1)
                  onChooseStars(starCount - 1);
              }
            : undefined
        }
      >
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={s.stars}
        >
          {stars.map(value => {
            const filled = value <= starCount;
            // Keep five glyphs on one row at the largest Dynamic Type size.
            const glyph = (
              <Text
                maxFontSizeMultiplier={2}
                tone={filled ? 'primary' : 'muted'}
                style={s.glyph}
              >
                {filled ? '★' : '☆'}
              </Text>
            );
            return form ? (
              <Pressable
                key={value}
                accessibilityRole="button"
                accessibilityLabel={t('receipt.rating.stars', { stars: value })}
                accessibilityState={{
                  disabled: form.sending,
                  selected: value === starCount,
                }}
                disabled={form.sending}
                onPress={() => {
                  if (interact()) onChooseStars(value);
                }}
                style={({ pressed }) => [s.star, pressed && s.pressed]}
              >
                {glyph}
              </Pressable>
            ) : (
              <View key={value} style={s.star}>
                {glyph}
              </View>
            );
          })}
        </View>
      </View>
      {form && (
        <>
          <TextField
            label={t('receipt.rating.comment')}
            value={form.comment}
            onChangeText={onChangeComment}
            multiline
            maxLength={500}
            editable={!form.sending}
            accessibilityState={{ disabled: form.sending }}
          />
          {form.error && (
            <Text tone="danger" accessibilityLiveRegion="polite">
              {t(form.error)}
            </Text>
          )}
          <Button
            label={t('receipt.rating.send')}
            disabled={!starCount}
            loading={form.sending}
            onPress={onSubmit}
          />
        </>
      )}
    </View>
  );
}

const useStyles = makeStyles(() => ({
  section: { paddingHorizontal: spacing.md, gap: spacing.sm },
  stars: { flexDirection: 'row', flexWrap: 'wrap' },
  star: {
    minWidth: touch.min,
    minHeight: touch.min,
    alignItems: 'center',
    justifyContent: 'center',
  },
  glyph: type.title,
  pressed: { opacity: opacity.pressed },
}));
