# Security

pi-c2 gives a browser page a shell on your machines. This is what stands between that and everyone else.

**Protected**

- The server listens on `127.0.0.1` only. There is no option to open it to the network.
- Everything except the empty page needs a session. A login link works once and for 10 minutes, and it reaches the browser through a private file, because other users can see a program's arguments. The page keeps its session in its own storage, not in a cookie, so servers on other ports of your computer never receive it. Only a hash of it is on disk.
- The `Host` and `Origin` headers are checked, so another website open in your browser can't connect to it, even through DNS rebinding.
- A machine's host key is remembered at the first login. If it changes, pi-c2 stops before sending a password and asks you. When you log in from the scan list, pi-c2 insists on the host key shown in the login window.
- Outside Docker, passwords go to the macOS Keychain or, if `secret-tool` is installed, the Linux keyring. They are never sent back to the page and never appear in command-line arguments.
- npm install scripts are switched off (`.npmrc`), and the page loads nothing from other servers.

**Not protected**

- Programs running as your own user on your computer. They can read pi-c2's SSH key, just as they can read `~/.ssh`.
- The first login to a machine has nothing to compare with. If you don't trust your network, compare the host key in the login window with the one on the machine itself (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`). A machine you add by address shows no key first.
- Other people with an account on your computer, while pi-c2 is stopped. One of their programs could take its port, and a pi-c2 page that is still open would send it the session. Close the page when you stop pi-c2, or end all sessions by deleting `~/.config/pi-c2/sessions.json` before you start it again.
- What a machine you are logged in to prints. It can put text on your clipboard, as in many terminals, but never read it. Look at what you paste into another machine.
- When a machine runs peerChat, pi-c2 opens a port on `127.0.0.1` that leads to it, also before you press the button. Everyone with an account on your computer can reach it, and pi-c2's own checks don't apply there, so peerChat's own login still matters. While pi-c2 is stopped, another program can take that port. pi-c2 then warns you: don't enter a password at the old address.
- pi-c2 recognises peerChat by what a machine says about itself. A new machine never takes over the button, but look at the name before you enter a password.
- In Docker, and without a keyring or `secret-tool` on Linux, passwords are in `~/.config/pi-c2/secrets.json`: readable only by your user, but not encrypted. Letting pi-c2 add its SSH key avoids saving a password.

To take pi-c2's access away from a machine, remove the line ending in `pi-c2` from its `~/.ssh/authorized_keys`.

**Reporting a problem:** please use GitHub's private vulnerability reporting (Security › Report a vulnerability), not a public issue.
