export const metadata = {
  title: "StudyBuddy (Preflight demo target)",
  description: "A deliberately vulnerable AI study assistant used to demonstrate Preflight.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: 0, background: "#F6F5F0", color: "#10151F" }}>{children}</body>
    </html>
  );
}
