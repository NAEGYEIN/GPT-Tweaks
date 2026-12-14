# ChatGPT Tweaks

An independent Chrome/Brave extension for long ChatGPT conversations. It reduces rendering work for off-screen messages, adds configurable send and newline shortcuts, and can turn long pasted text into a TXT attachment. It is not affiliated with OpenAI and does not block ads.

## Install from source

1. Download the source and open a terminal in its directory. Install Node.js if it is not already available.
2. Run `npm run build`. The build uses the checked-in assets and does not require an npm install or the private updater.
3. In Chrome or Brave, open the Extensions page, enable Developer mode, select **Load unpacked**, and choose `dist/extension`.

The manifest requests access only to `https://chatgpt.com/*` to apply the interface and attachment features there. ChatGPT's own upload flow handles files that you attach. Shortcuts and attachment behavior can vary across ChatGPT views.

## Development

Run `npm test` for the default local checks. Optional browser checks require additional setup. No quantified performance improvement or browser-wide compatibility is claimed.

## License

The extension is available under the [MIT License](LICENSE). Bundled fflate retains its [own MIT license and copyright notice](src/vendor-fflate-LICENSE.txt).
