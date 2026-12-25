// Apart from lib/theme.ts because the root layout is a server component, and
// that file uses a client-only hook.
export const STORAGE_KEY = "agentsphere_theme";
/** The workspace "/" opens. */
export const ACTIVE_KEY = "agentsphere_active_workspace";

/**
 * Runs in <head> before first paint: sets the theme (saved choice, else the
 * system's) and enables the CSS page entrance only for users who allow
 * motion. Without this, a dark-theme user would see a white flash.
 *
 * "first-visit" marks the one case where "/" is known to be an empty canvas
 * before anything has loaded, so its welcome can be painted straight away.
 */
export const HEAD_SCRIPT = `(function(){var c=document.documentElement.classList,t=null;
try{t=localStorage.getItem("${STORAGE_KEY}");
if(location.pathname==="/"&&!localStorage.getItem("${ACTIVE_KEY}"))c.add("first-visit")}catch(e){}
try{if(t==="dark"||(t!=="light"&&matchMedia("(prefers-color-scheme: dark)").matches))c.add("dark");
if(!matchMedia("(prefers-reduced-motion: reduce)").matches)c.add("motion")}catch(e){}})()`;
