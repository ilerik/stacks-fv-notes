;; local probe (ours): reads block time through the fork
(define-read-only (now) stacks-block-time)
(define-read-only (height) stacks-block-height)
