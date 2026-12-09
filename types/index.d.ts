declare module 'claude-code' {
  interface PluginState {
    'inline-images': {
      /**
       * Whether the person clicked a picture to switch it from the size it
       * is usually drawn at; one value per picture, absent until a click.
       */
      isResized: StateFamily<boolean>
    }
  }
}
