import { defineConfig } from 'wxt';

// See https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-svelte'],
  manifest: {
    name: 'Floatchamp',
    description: 'Browser extension for Floatplane live streams.',
    host_permissions: ['https://api.betterttv.net/*', 'https://cdn.betterttv.net/*'],
    permissions: ['storage'],
    browser_specific_settings: {
      gecko: {
        id: 'floatchamp@floatchamp.local',
        data_collection_permissions: {
          required: ['none'],
          optional: [],
        },
      },
    },
    action: {
      default_title: 'Floatchamp',
    },
  },
});
