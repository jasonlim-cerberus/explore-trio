-- Global shortcuts for Trio and Quad (Hammerspoon, https://www.hammerspoon.org).
--   Option+T: new Trio window
--   Option+Q: new Quad window
-- Copy this into ~/.hammerspoon/init.lua and set TRIO_DIR to where you cloned the repository.
-- Windows open in your home folder; change the "-d" argument to use another folder.

local TRIO_DIR = os.getenv("HOME") .. "/trio"

local function launchTrio(extraArgs)
  local args = { TRIO_DIR .. "/trio_cli.py", "-d", os.getenv("HOME") }
  for _, a in ipairs(extraArgs or {}) do table.insert(args, a) end
  hs.task.new("/usr/bin/python3", nil, args):start()
end

hs.hotkey.bind({"alt"}, "t", function() launchTrio() end)
hs.hotkey.bind({"alt"}, "q", function() launchTrio({ "--quad" }) end)
