import { ScrollView } from 'react-native';
import { Link } from 'expo-router';
import { ThemedText, Card, Avatar } from '@/components';

export default function HomeScreen() {
  return (
    <ScrollView>
      <ThemedText type="title">Home</ThemedText>
      <Card title="First" />
      <Card title="Second" elevated />
      <Avatar size={32} />
      <Link href="/modal">Open modal</Link>
    </ScrollView>
  );
}
