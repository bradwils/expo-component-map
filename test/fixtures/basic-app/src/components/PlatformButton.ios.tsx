import { Pressable, Text } from 'react-native';

export function PlatformButton({ label }: { label: string }) {
  return (
    <Pressable>
      <Text>{label} (iOS)</Text>
    </Pressable>
  );
}
