import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC is needed so NestJS decorators and their metadata work in tests.
export default defineConfig({
  test: {
    globals: false,
    root: './',
    // A file's setup creates and migrates its own database, which can take more than the
    // 10 s default when every file runs at once on the CI machine.
    hookTimeout: 60_000,
  },
  plugins: [swc.vite({ module: { type: 'es6' } })],
});
