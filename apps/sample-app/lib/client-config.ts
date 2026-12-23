// DELIBERATELY VULNERABLE (Preflight demo target): failure mode 5.
// Any variable prefixed NEXT_PUBLIC_ is copied into the JavaScript sent to every browser.
// Putting a provider key here publishes it to anyone who opens dev tools.
export const clientConfig = {
  openaiKey: process.env.NEXT_PUBLIC_OPENAI_API_KEY,
  appName: "StudyBuddy",
};
