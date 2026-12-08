// Binary font modules: wrangler `rules` (type "Data") imports *.ttf as ArrayBuffer.
declare module '*.ttf' {
  const data: ArrayBuffer;
  export default data;
}
