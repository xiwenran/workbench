import {lstat,mkdir,realpath} from 'node:fs/promises';
import path from 'node:path';

export async function createExclusiveRun(root){
 const parent=await realpath(path.dirname(root));
 if(path.join(parent,path.basename(root))!==root)throw Error('Runtime path must be canonical');
 await mkdir(root,{mode:0o700});
 const info=await lstat(root);
 if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid()||(info.mode&0o077)!==0)throw Error('Runtime ownership or permissions invalid');
}

export function isolationPolicy({root,readPaths,proxyPort=17897}){
 if(!Number.isInteger(proxyPort)||proxyPort<1024||proxyPort>65535)throw Error('Invalid proxy port');
 for(const p of [root,...readPaths])if(!path.isAbsolute(p)||path.normalize(p)!==p)throw Error('Absolute canonical paths required');
 const q=JSON.stringify;
 return `(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:${proxyPort}"))
(deny mach-lookup (global-name "com.apple.mDNSResponder"))
(deny mach-lookup (global-name "com.apple.pasteboard.1"))
(deny mach-lookup (global-name "com.apple.securityd"))
(deny file-read-data (subpath "/Volumes"))
(deny file-read-data (require-all (subpath "/private/var/folders") (require-not (subpath ${q(root)}))))
(deny file-read-data (require-all (subpath "/private/tmp") (require-not (subpath ${q(root)}))))
(deny file-read-data (require-all (subpath "/Users")
 ${[root,...readPaths].map(p=>`(require-not (subpath ${q(p)}))`).join('\n ')}))
(deny file-write* (require-all (require-not (subpath ${q(root)})) (require-not (literal "/dev/null"))))
`;
}
