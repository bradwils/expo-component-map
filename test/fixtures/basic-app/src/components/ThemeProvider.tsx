import React from 'react';
import { View } from 'react-native';

export class ThemeProvider extends React.Component<{ children?: React.ReactNode }> {
  render() {
    return <View style={{ flex: 1 }}>{this.props.children}</View>;
  }
}
