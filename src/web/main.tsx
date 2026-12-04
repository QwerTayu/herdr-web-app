import { render } from "preact";
import { App } from "./app.ts";
import { followComposition } from "./composition.ts";
import "./style.css";
import { inlineTouchIcon } from "./touch-icon.ts";
import { AppView } from "./ui/AppView.tsx";
import { followVisualViewport, followWidth } from "./viewport.ts";

inlineTouchIcon();
followVisualViewport(document.documentElement);
followComposition();
render(<AppView app={new App(followWidth())} />, document.body);
