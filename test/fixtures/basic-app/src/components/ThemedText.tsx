import { memo } from 'react';
import { Text, View, type TextProps, type ViewProps } from 'react-native';

export const ThemedText = memo(function ThemedText({ type, ...rest }: TextProps & { type?: string }) {
  return <Text {...rest} />;
});

export function ThemedView(props: ViewProps) {
  return <View {...props} />;
}
