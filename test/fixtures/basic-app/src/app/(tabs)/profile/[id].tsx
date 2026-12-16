import { useLocalSearchParams } from 'expo-router';
import { Card } from '@/components';

const ProfileDetail = () => {
  const { id } = useLocalSearchParams();
  return <Card title={String(id)} />;
};

export default ProfileDetail;
