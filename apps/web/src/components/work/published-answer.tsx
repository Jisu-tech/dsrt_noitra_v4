import { MarkdownContent } from "@/components/work/markdown-content";
import { ResponseActions } from "@/components/work/response-actions";
import { projectExtractiveAnswerV1 } from "./published-answer-projection";

/** Render only the known strict extractive envelope; all other published text remains unchanged. */
export function PublishedAnswer({ content, contentSha256, fileName }: {
  content: string;
  contentSha256: string;
  fileName: string;
}) {
  const projected = projectExtractiveAnswerV1(content, contentSha256);
  if (!projected) return <><MarkdownContent content={content} /><ResponseActions text={content} fileName={fileName} /></>;

  return <>
    <div aria-label="Source excerpts">
      {projected.delivery.excerpts.map((excerpt) => <blockquote key={excerpt.excerptId}>
        <p>{excerpt.text}</p>
        <footer>Source {excerpt.source.fragmentId} · bytes {excerpt.source.startByte}–{excerpt.source.endByte}</footer>
      </blockquote>)}
      <span className="fixture-label">Source-linked excerpts</span>
    </div>
    <ResponseActions text={projected.copyText} fileName={fileName} />
  </>;
}

