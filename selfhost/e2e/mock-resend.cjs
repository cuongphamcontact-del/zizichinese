const http=require('http');const fs=require('fs');
http.createServer((q,s)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{fs.appendFileSync(process.argv[2],b+'\n');s.writeHead(200,{'content-type':'application/json'});s.end('{"id":"mock"}');});}).listen(6101,'127.0.0.1');
