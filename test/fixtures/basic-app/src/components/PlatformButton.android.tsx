import { TouchableNativeFeedback, Text } from 'react-native';

export function PlatformButton({ label }: { label: string }) {
  return (
    <TouchableNativeFeedback>
      <Text>{label} (Android)</Text>
    </TouchableNativeFeedback>
  );
}
