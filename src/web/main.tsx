import { render } from "preact";
import { App } from "./app.ts";
import "./style.css";
import { AppView } from "./ui/AppView.tsx";
import { followVisualViewport } from "./viewport.ts";

followVisualViewport(document.documentElement);
render(<AppView app={new App()} />, document.body);
