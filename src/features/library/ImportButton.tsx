import type { Ref } from 'react';
import { UploadIcon } from '../../components/Icons';

export interface ImportButtonProps {
  /** Opens the import dialog. */
  onOpen: () => void;
  /** The library keeps a ref so closing the dialog returns focus here. */
  triggerRef?: Ref<HTMLButtonElement>;
}

/**
 * The Library's single import action (TASKS M1-08).
 *
 * All import inputs — drop zone, path list, URL — live in `ImportDialog` now;
 * this button only opens it, so the header keeps one primary action.
 */
export default function ImportButton({ onOpen, triggerRef }: ImportButtonProps) {
  return (
    <button ref={triggerRef} type="button" className="btn btn--primary" onClick={onOpen}>
      <UploadIcon size={15} />
      Import
    </button>
  );
}
