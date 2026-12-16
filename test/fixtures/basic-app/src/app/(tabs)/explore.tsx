import { View } from 'react-native';
import Card from '../../components/Card';
import { PlatformButton } from '@/components/PlatformButton';
import { ThemedView } from '@/components/ThemedText';

export default function ExploreScreen() {
  return (
    <ThemedView>
      <View>
        <Card title="Explore" />
        <PlatformButton label="Go" />
      </View>
    </ThemedView>
  );
}
