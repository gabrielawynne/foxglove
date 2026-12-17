<div align="center">

```text
                          B
                       *  %
                        .@8
                      @} $_@@.
                   ~@<  @
                    $@ X$ <$$
                 $@$@@ @   @$Y$
                  $Y   @
                      @f"@$%
                  "$% $  $@$@$&
                   @$ @   >$  B
              ($@$B@  @
             @$@$$$  @@*$@$
             @# $@   $@ @@
                     $   $/$@@B
                    @B   $%@$@$$^
              B@$&^@ $    l$ $$@$@8@
                @$   $@     @@  k $@
             l$@$$@$  $-     ^$%@^
            @$@$@@$@  @ @@$
          @$$$$$$$@$ z@   ^@
       $         $$  U@_@ $@$$
       ;@$@ @`B   ,$  @n@@;$@$$8
         _&@`@B`@$@W  @u@@@W$$$$@"
         iB@"@$8      @h $$@0$@$%B@8@''
                  !$ @'x  $@     @8 <@$
               .@$Y@$ @/  $    Q#. @B
              B@$@z   $t @$)@@'W#' @
             @$@$@@$   @     $@@I@$I
          B$@$@$@$$@   @@$8
       $$$@@$@$$@$@$  @ @@ $$
     @$? ^c    \Y@$  @d 1fl$$|
       $$8 @ `+   $    k@$W@@$$@
         |@$ @Y $ .@   @@@@@$$@$@
         |$$.@@ .      8@$$@#$@$@$@
           BB*         #@$@$B@     $@'^
                '@@'@B %@Y    B *$  l$@
                  $@  @|  ^  #@c% $@$
              {@$$@Lb $Q[@&@${O$:@@
          @$@@$$@@u@@$    l@$@@@@@
         @  .'B@$@$@@.  .   8@@$]
         '@$.ba   i@$   @@             &8&$@@@$
@$@;        @@@  @  $@  @@         @$@$$@  $
 BW@@@$`.   $@$$ @$Y@@@ @%     '@$$$@B B$@$.
   @    \@   $$$       M$    $$@$@$ }$$ $@
   @@     &            @    $$@m$@   $@$@
    @$@$$0O0          @n   $xB@^  ~+?a*$@
    @$$@@i$@$$@$     @$x  \     @$@$@$$$
      @$@] 8B^$@$@.  $@   8   `$BB$@$%
        @$@@$& @ $@  $@ @ :@
             $@   @$ @@k  @
             ,8%*  @ $@ @^
                 @W  @@M
                  .$ @@q
                   ] @$
                     @@
                     $b
```

# Foxglove

**Let Claude control your real Firefox.**
Your tabs, your logins, your browser. An MCP server plus a Firefox extension.

</div>

Foxglove is a Firefox counterpart to Claude in Chrome. Claude Code (or any MCP client) can open tabs, read pages, click, type, upload files, read the console and network log, and take screenshots, in the Firefox you already use.

```
Claude Code ──stdio──> server.js (MCP) ──ws://127.0.0.1:8765──> Foxglove extension ──> your tabs
```

## Install

**1. The extension.** Download `foxglove-x.y.z.xpi` from [Releases](../../releases) and drag it into a Firefox window. It is signed by Mozilla, so it installs permanently in regular Firefox 140+.

**2. The MCP server** (needs Node 18+):

```sh
git clone https://github.com/gabrielawynne/foxglove
cd foxglove && npm install
claude mcp add foxglove -s user -- node /absolute/path/to/foxglove/server.js
```

Restart Claude Code. The Foxglove toolbar icon shows a green badge with the number of connected Claude sessions.

## Tools

| Tool | What it does |
|---|---|
| `tabs_list` | List open tabs (ids, titles, URLs) |
| `tab_create` / `tab_close` / `tab_activate` | Open (and wait for load), close, or switch to a tab |
| `navigate` | Load a URL, or `back` / `forward` / `reload`, and wait for it to finish |
| `read_page` | Page text plus numbered interactive elements: `[12] button "Sign in" @(340,220)` |
| `find` | Only the interactive elements whose label matches a query |
| `click` / `hover` | By element ref or by viewport coordinates |
| `type` | Fill inputs, textareas, contenteditable, selects; optionally submit |
| `press_key` | `Enter`, `Tab`, `shift+Tab`, `Escape`, arrows, `Backspace`, `ctrl+a`… with their default behavior emulated |
| `upload_file` | Attach local files to a file input, or drop them on a drag-and-drop zone |
| `scroll` | Scroll by pixels or bring an element into view |
| `wait_for` | Wait for text or a CSS selector to appear (or disappear) |
| `screenshot` | Visible area or the full page |
| `resize_window` | Set the window size |
| `handle_dialogs` | Auto-answer `alert` / `confirm` / `prompt` so they don't block the page |
| `read_console` | Console messages, page errors, and auto-answered dialogs |
| `read_network` | Requests the tab made: status, method, type, URL |
| `run_js` | Run JavaScript in the page and return the result |

Several Claude sessions can drive the browser at once. Each server takes the first free port in 8765–8774, and the extension connects to all of them.

## Security

Foxglove gives the connected Claude session the same access to your browser that you have: your logged-in sites, your cookies, any page. Use it the way you would use Claude in Chrome.

- The server listens on `127.0.0.1` only and accepts only WebSocket connections whose Origin is `moz-extension://`, so websites can't connect to it.
- The extension connects to the local server only. It talks to nothing else.
- The network log is kept in memory, only while a Claude session is connected, and only for the last 500 requests per tab.
- Console capture starts the first time Claude asks for a page's console. Before that, Foxglove doesn't touch the page's `console`.
- `read_page` never reports the contents of password fields.
- `upload_file` can read any file your user account can read. Claude Code asks for your permission before calling it, as it does for every MCP tool, unless you've allowed it.

## Limits

- Clicks and keys are synthetic events (`isTrusted: false`). Most sites accept them, but a few ignore them. Anything that requires a real user gesture won't work: native file pickers, fullscreen, clipboard writes on some sites.
- `hover` fires mouse events, but CSS `:hover` styles don't apply.
- Firefox blocks extensions on `about:` pages, addons.mozilla.org, and Mozilla account pages.
- Iframes: page tools act on the top frame only.

## Development

```sh
npm test          # end-to-end: throwaway Firefox profile, two MCP clients, every tool against a local test page
npm run dev       # throwaway Firefox with the extension loaded, auto-reloading
npm run lint      # web-ext lint
npm run sign      # sign with AMO (unlisted). Needs WEB_EXT_API_KEY / WEB_EXT_API_SECRET in .env
```

The test uses its own ports (18765+), so it never touches a Firefox where Foxglove is installed. To ship a new version, bump `version` in `extension/manifest.json` and `package.json`, run `npm test`, then `npm run sign`, and attach the `.xpi` from `web-ext-artifacts/` to a GitHub release.

## License

MIT
