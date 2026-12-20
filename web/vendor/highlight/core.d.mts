declare const highlight: {
  registerLanguage(name: string, language: any): void;
  highlight(code: string, options: {language: string}): {
    _emitter: {rootNode: { children: any[] }};
  };
};
export default highlight;
