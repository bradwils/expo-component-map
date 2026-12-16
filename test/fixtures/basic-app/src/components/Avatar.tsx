import { Image } from 'expo-image';

export default function Avatar({ size = 24 }: { size?: number }) {
  return <Image source={require('../../assets/avatar.png')} style={{ width: size, height: size }} />;
}
