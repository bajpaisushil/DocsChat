// Vercel entry point. Nothing else uses this file: Docker and local runs start dist/index.js.
//
// Vercel's Express support looks for app, index or server at the project root before it looks in
// src/, and takes the first file that imports express. Without this file it picks src/app.ts,
// which exports a factory instead of the app, and compiles the TypeScript with its own settings.
// The bare import below is what that detection looks for; the app itself comes from the build
// output of `npm run build`.
import 'express';
import app from './dist/index.js';

export default app;
