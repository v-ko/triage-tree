import { marked, type Token, type Tokens } from "marked";
import React, { Fragment, type ReactNode, useMemo, useState } from "react";
import { CheckMarkIcon, CopyIcon } from "./Icons";

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function safeHref(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    return SAFE_LINK_PROTOCOLS.has(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

function safeLocalBlobSrc(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\/api\/blobs\/[^/?#\\]+\/[^/?#\\]+$/.test(trimmed)) return trimmed;
  return null;
}

export function shouldStartEditOnPreviewClick(e: React.MouseEvent): boolean {
  const target = e.target as HTMLElement | null;
  if (target?.closest("a, button, input, summary, label")) {
    return false;
  }
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.toString().length > 0) {
    return false;
  }
  return true;
}

const CodeBlock: React.FC<{ lang: string; text: string }> = ({ lang, text }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="md-code-block">
      <div className="md-code-bar">
        <span className="md-code-lang">{lang || "text"}</span>
        <button
          type="button"
          className={`md-code-copy ${copied ? "copied" : ""}`}
          title="Copy code"
          onClick={handleCopy}
        >
          {copied ? <CheckMarkIcon /> : <CopyIcon />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="md-code-pre">
        <code>{text}</code>
      </pre>
    </div>
  );
};

function renderInline(tokens: Token[] | undefined, keyPrefix: string): ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  return tokens.map((tok, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (tok.type) {
      case "text": {
        const t = tok as Tokens.Text;
        return t.tokens ? (
          <Fragment key={key}>{renderInline(t.tokens, key)}</Fragment>
        ) : (
          <Fragment key={key}>{t.text}</Fragment>
        );
      }
      case "escape":
        return <Fragment key={key}>{(tok as Tokens.Escape).text}</Fragment>;
      case "strong":
        return <strong key={key}>{renderInline((tok as Tokens.Strong).tokens, key)}</strong>;
      case "em":
        return <em key={key}>{renderInline((tok as Tokens.Em).tokens, key)}</em>;
      case "del":
        return <del key={key}>{renderInline((tok as Tokens.Del).tokens, key)}</del>;
      case "codespan":
        return (
          <code key={key} className="md-inline-code">
            {(tok as Tokens.Codespan).text}
          </code>
        );
      case "br":
        return <br key={key} />;
      case "link": {
        const l = tok as Tokens.Link;
        const href = safeHref(l.href);
        const label = l.tokens ? renderInline(l.tokens, key) : l.text;
        return href ? (
          <a
            key={key}
            className="md-link"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            {label}
          </a>
        ) : (
          <Fragment key={key}>{label}</Fragment>
        );
      }
      case "image": {
        const img = tok as Tokens.Image;
        const localSrc = safeLocalBlobSrc(img.href);
        if (localSrc) {
          return (
            <img
              key={key}
              className="md-image"
              src={localSrc}
              alt={img.text || ""}
              title={img.title || undefined}
            />
          );
        }
        const extHref = safeHref(img.href);
        const label = `[${img.text || "image"}]`;
        return extHref ? (
          <a
            key={key}
            className="md-link md-img-alt"
            href={extHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            {label}
          </a>
        ) : (
          <span key={key} className="md-img-alt">
            {label}
          </span>
        );
      }
      case "html":
        return <Fragment key={key}>{(tok as Tokens.HTML).text}</Fragment>;
      default:
        return <Fragment key={key}>{"raw" in tok ? String(tok.raw) : ""}</Fragment>;
    }
  });
}

function renderBlocks(tokens: Token[] | undefined, keyPrefix: string): ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  const out: ReactNode[] = [];

  tokens.forEach((tok, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (tok.type) {
      case "space":
        return;
      case "heading": {
        const h = tok as Tokens.Heading;
        const children = renderInline(h.tokens, key);
        const level = Math.min(Math.max(h.depth, 1), 6);
        if (level === 1) out.push(<h1 key={key}>{children}</h1>);
        else if (level === 2) out.push(<h2 key={key}>{children}</h2>);
        else if (level === 3) out.push(<h3 key={key}>{children}</h3>);
        else if (level === 4) out.push(<h4 key={key}>{children}</h4>);
        else if (level === 5) out.push(<h5 key={key}>{children}</h5>);
        else out.push(<h6 key={key}>{children}</h6>);
        return;
      }
      case "paragraph":
        out.push(<p key={key}>{renderInline((tok as Tokens.Paragraph).tokens, key)}</p>);
        return;
      case "text": {
        const t = tok as Tokens.Text;
        out.push(<p key={key}>{t.tokens ? renderInline(t.tokens, key) : t.text}</p>);
        return;
      }
      case "code": {
        const c = tok as Tokens.Code;
        out.push(<CodeBlock key={key} lang={c.lang || ""} text={c.text} />);
        return;
      }
      case "blockquote":
        out.push(<blockquote key={key}>{renderBlocks((tok as Tokens.Blockquote).tokens, key)}</blockquote>);
        return;
      case "list": {
        const list = tok as Tokens.List;
        const hasTask = list.items.some((item) => item.task);
        const items = list.items.map((item, idx) => {
          const itemKey = `${key}-li-${idx}`;
          const content = item.tokens.some(
            (sub) => sub.type === "list" || sub.type === "code" || sub.type === "blockquote"
          )
            ? renderBlocks(item.tokens, itemKey)
            : item.tokens.map((sub, sIdx) =>
                sub.type === "text" && (sub as Tokens.Text).tokens ? (
                  <Fragment key={`${itemKey}-${sIdx}`}>
                    {renderInline((sub as Tokens.Text).tokens, `${itemKey}-${sIdx}`)}
                  </Fragment>
                ) : (
                  <Fragment key={`${itemKey}-${sIdx}`}>
                    {renderBlocks([sub], `${itemKey}-${sIdx}`)}
                  </Fragment>
                )
              );
          return (
            <li key={itemKey} className={item.task ? "md-task-li" : undefined}>
              {item.task && (
                <input
                  type="checkbox"
                  className="md-task-check"
                  checked={Boolean(item.checked)}
                  readOnly
                  tabIndex={-1}
                />
              )}
              <span>{content}</span>
            </li>
          );
        });
        out.push(
          list.ordered ? (
            <ol key={key} start={list.start || 1}>
              {items}
            </ol>
          ) : (
            <ul key={key} className={hasTask ? "md-task-list" : undefined}>
              {items}
            </ul>
          )
        );
        return;
      }
      case "table": {
        const tbl = tok as Tokens.Table;
        out.push(
          <div key={key} className="md-table-wrap">
            <table>
              <thead>
                <tr>
                  {tbl.header.map((cell, ci) => (
                    <th
                      key={`${key}-th-${ci}`}
                      style={{ textAlign: tbl.align[ci] || undefined }}
                    >
                      {renderInline(cell.tokens, `${key}-th-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tbl.rows.map((row, ri) => (
                  <tr key={`${key}-tr-${ri}`}>
                    {row.map((cell, ci) => (
                      <td
                        key={`${key}-td-${ri}-${ci}`}
                        style={{ textAlign: tbl.align[ci] || undefined }}
                      >
                        {renderInline(cell.tokens, `${key}-td-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        return;
      }
      case "hr":
        out.push(<hr key={key} />);
        return;
      case "html":
        if ((tok as Tokens.HTML).text.trim()) {
          out.push(
            <p key={key} className="md-raw-html">
              {(tok as Tokens.HTML).text.trim()}
            </p>
          );
        }
        return;
      default:
        if ("raw" in tok && String(tok.raw).trim()) {
          out.push(<p key={key}>{String(tok.raw)}</p>);
        }
    }
  });

  return out;
}

export const MarkdownContent: React.FC<{ text: string; className?: string }> = ({
  text,
  className,
}) => {
  const tokens = useMemo(() => marked.lexer(text, { gfm: true, breaks: true }), [text]);
  return (
    <div className={className ? `md-content ${className}` : "md-content"}>
      {renderBlocks(tokens, "md")}
    </div>
  );
};
