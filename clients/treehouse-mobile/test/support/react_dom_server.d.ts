// The tests render on the server only to press a screen's buttons; the package ships no types of its own.
declare module "react-dom/server" {
  export function renderToStaticMarkup(element: import("react").ReactNode): string;
}
