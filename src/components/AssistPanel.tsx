import AiAssistant from "./AiAssistant";

/** Worksheet selections are snapshots; generated scripts open in a fresh worksheet. */
export default function AssistPanel({ text, selection, connectionId, errorText = "", planText = "" }: {
  text: string; selection: string; connectionId: string; schema: string; editorId: string;
  onApply: (text: string) => void; errorText?: string; planText?: string;
}) {
  const source = [selection || text, errorText && "Worksheet error:\n" + errorText, planText && "User-requested explain plan:\n" + planText].filter(Boolean).join("\n\n");
  return <AiAssistant compact source={source} connectionId={connectionId} initialAction="explain" />;
}
