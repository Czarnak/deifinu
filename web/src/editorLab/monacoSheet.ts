// See scripts/monacoLabStyles.ts. The lab uses a single document. Follow the
// lifetime of Monaco's node, including removal and reinsertion on layout changes.
class MonacoSheet extends HTMLElement {
  readonly sheet = new CSSStyleSheet({ media: "screen" });
  private css = "";

  override get textContent(): string {
    return this.css;
  }

  override set textContent(value: string | null) {
    this.css = value ?? "";
    this.sheet.replaceSync(this.css);
  }

  connectedCallback(): void {
    this.hidden = true;
    this.ownerDocument.adoptedStyleSheets.push(this.sheet);
  }

  disconnectedCallback(): void {
    const sheets = this.ownerDocument.adoptedStyleSheets;
    const index = sheets.indexOf(this.sheet);
    if (index >= 0) sheets.splice(index, 1);
  }
}

customElements.define("deifinu-lab-monaco-sheet", MonacoSheet);
