import React from "react";

export interface DetailMetadataSectionProps {
  metadata: Record<string, string>;
  metaKey: string;
  metaVal: string;
  onMetaKeyChange: (val: string) => void;
  onMetaValChange: (val: string) => void;
  onAddMeta: () => void;
  onRemoveMeta: (key: string) => void;
}

export const DetailMetadataSection: React.FC<DetailMetadataSectionProps> = ({
  metadata,
  metaKey,
  metaVal,
  onMetaKeyChange,
  onMetaValChange,
  onAddMeta,
  onRemoveMeta,
}) => {
  const extraMeta = Object.entries(metadata);

  return (
    <div>
      <span className="detail-label">Metadata</span>
      <div className="detail-meta-list">
        {extraMeta.map(([k, v]) => (
          <div key={k} className="detail-meta-row">
            <span className="detail-meta-key">{k}</span>
            <span className="detail-meta-val">{v}</span>
            <button
              type="button"
              className="detail-meta-del"
              onClick={() => onRemoveMeta(k)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      <div className="detail-meta-add">
        <input
          type="text"
          value={metaKey}
          placeholder="key (e.g. repo)"
          onChange={(e) => onMetaKeyChange(e.target.value)}
        />
        <input
          type="text"
          value={metaVal}
          placeholder="value"
          onChange={(e) => onMetaValChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onAddMeta();
            }
          }}
        />
        <button className="detail-chip" type="button" onClick={onAddMeta}>
          + Add
        </button>
      </div>
    </div>
  );
};
