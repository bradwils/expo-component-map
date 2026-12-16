import { memo } from 'react';
import { Text } from 'react-native';
import * as UI from '@/components';

function ProfileScreen() {
  return (
    <UI.ThemedView>
      <Text>Profile</Text>
      <UI.Card title="Me" />
    </UI.ThemedView>
  );
}

export default memo(ProfileScreen);
