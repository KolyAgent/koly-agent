# Vendored Solidity libraries

Only the source the contracts compile against is kept here, with each library's license and README.

| Library | Version | Kept |
| --- | --- | --- |
| [forge-std](https://github.com/foundry-rs/forge-std) | 1.11.0 | `src/` |
| [OpenZeppelin Contracts](https://github.com/OpenZeppelin/openzeppelin-contracts) | 5.4.0 | `contracts/` |

To update one, replace its folder with the same paths from the new release and run `forge build && forge test`.
