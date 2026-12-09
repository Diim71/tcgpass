declare module "*.css";

// App Bridge navigation element (rendered by Shopify admin, not Polaris).
declare namespace JSX {
  interface IntrinsicElements {
    "s-app-nav": React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement>;
  }
}
