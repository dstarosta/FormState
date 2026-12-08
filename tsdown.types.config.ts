import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: 'src/index.ts',
  checks: {
    bundlerTimings: false,
  },
  clean: true,
  dts: {
    dtsOnly: true,
    sourcemap: true,
  },
  platform: 'neutral',
});
