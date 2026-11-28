;; local probe (ours): reads live hBTC state through the fork
(define-read-only (share-price) (contract-call? 'SP1S1HSFH0SQQGWKB69EYFNY0B1MHRMGXR3J1FH4D.state-hbtc-v1 get-share-price))
(define-read-only (now) stacks-block-time)
