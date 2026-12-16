import { forwardRef } from 'react';
import { View } from 'react-native';
import { ThemedText } from './ThemedText';

type Props = { title: string; elevated?: boolean };

const Card = forwardRef<View, Props>(({ title }, ref) => (
  <View ref={ref}>
    <ThemedText type="subtitle">{title}</ThemedText>
  </View>
));

export default Card;
