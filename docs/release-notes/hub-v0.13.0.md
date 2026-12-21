## Pegasus Hub 0.13.0

Fixes installing and updating Integration Manager and other integrations that changed how they are built in December 2026. No Bridge update needed (0.5.0 stays current).

### Fixed
- **Integration Manager 3.4 and newer, Plex 1.6 and newer, Samsung TV 1.6 and newer install and update again.** These releases no longer include a `requirements.txt` (only `pyproject.toml` and `uv.lock`), and the hub's update stopped with "Multiple top-level packages discovered in a flat-layout", leaving them on their old versions. The hub now installs the dependencies `pyproject.toml` lists, at the exact versions in `uv.lock`, the same ones the integration's own release uses.
- **Integrations written for Python 3.14 start.** When an integration asks for a newer Python than the hub image has (its `.python-version` or `requires-python`), the hub fetches that version once and keeps it in `/data/python`, so it survives image updates. 17 catalog integrations now ask for Python 3.14, among them Integration Manager, Plex, Samsung TV, Broadlink, Lutron, Yamaha AVR, Music Assistant, JVC and Daikin.
- **Integration Manager's remote page opens on the hub.** Its new web view entity (3.4.0) worked out its address as `127.0.0.1`, which on the remote is the remote itself. The hub now tells it the hub's own address.

### New
- **`PEGASUS_HUB_ADDRESS`** for every integration: the address the remote reaches the hub at, for pages and links an integration hands to the remote. See [DEVELOPERS.md](https://github.com/Sat32blk/Pegasus/blob/main/DEVELOPERS.md).

### Compatibility
All 126 custom integrations in the Integration Manager catalog were tested at their latest releases: **118 work**, including the 7 new ones since November (Daikin, Symphony VP, Tesseract VP, Stream View, Philips Titan OS TV, AudioControl Hyperion, Batocera Retro Control). The rest are written in .NET or Rust, which the hub can't build, or have problems of their own. Full list: [COMPATIBILITY.md](https://github.com/Sat32blk/Pegasus/blob/main/COMPATIBILITY.md).

### Updating
1. Pull the new image: `docker pull ghcr.io/sat32blk/pegasus-hub:latest`, then recreate the container.
2. On the hub page, press **Update to …** on each integration that has one (Integration Manager, Plex and the others that were stuck). An integration installed at a fixed version has no such button; install the version you want from its GitHub address.
3. The first integration that needs Python 3.14 takes a little longer to install while the hub fetches it.
