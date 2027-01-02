import { listenForPush } from "./push.ts";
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
const app = new App(followWidth());
listenForPush((place) => app.openPush(place));
render(<AppView app={app} />, document.body);
