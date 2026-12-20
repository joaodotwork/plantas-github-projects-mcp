# Records the README demo: a Claude Code session driving the public demo board.
#
# Before recording:
#   1. Clone https://github.com/joaodotwork/plantas-github-projects-mcp-demo to ~/Dev
#   2. pnpm build && node demo/seed.mjs    (first time)   or   node demo/reset.mjs   (re-recording)
#   3. vhs demo/demo.tape                  (run from the repo root; needs vhs, ttyd and ffmpeg)
#
# Responses are live, so the Sleep after each prompt is a guess: check the result and adjust.

Output demo/demo.gif
Output demo/demo.mp4
Set Shell bash
Set FontSize 15
Set Width 1180
Set Height 800
Set Padding 16
Set Framerate 20
Set TypingSpeed 35ms

Hide
Type "cd ~/Dev/plantas-github-projects-mcp-demo && export PS1='$ ' && alias claude='command claude --strict-mcp-config --mcp-config .mcp.json --allowedTools mcp__github-projects' && clear"
Enter
Sleep 1s
Show

Type "claude"
Enter
Sleep 8s
Type "What's on the Plantas MCP demo board? Keep it short."
Sleep 500ms
Enter
Sleep 17s
Type "Move 'Repot the monstera' to In Progress and put it in the current sprint."
Sleep 500ms
Enter
Sleep 17s
Type "Add a Blocked option to Status. Dry run first, then apply it."
Sleep 500ms
Enter
Sleep 26s
Screenshot demo/final.png
