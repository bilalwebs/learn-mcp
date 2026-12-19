// Lets a test import a source file's text with `import text from "../src/x.ts?raw"`.
declare module "*?raw" {
  const content: string;
  export default content;
}
