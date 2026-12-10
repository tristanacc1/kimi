import {timingSafeEqual,createHash} from 'node:crypto';

// Mount once on the gateway's existing Express app after express.json().
// getSocket returns the authenticated Baileys socket for Kimi's sending account.
export function mountKimiSend(app,getSocket,secret){
  if(!secret)throw Error('A gateway bearer token is required');
  const digest=s=>createHash('sha256').update(s).digest();
  app.post('/kimi/send',async(req,res)=>{
    if(!timingSafeEqual(digest(req.get('authorization')||''),digest('Bearer '+secret)))return res.sendStatus(403);
    const {to,text}=req.body||{};
    if(!/^[1-9]\d{7,14}@s\.whatsapp\.net$/.test(to)||typeof text!=='string'||!text.trim())return res.sendStatus(400);
    try{const result=await getSocket().sendMessage(to,{text});if(!result?.key?.id)throw Error();
      res.json({messageId:result.key.id});}catch{res.status(502).json({error:'Check WhatsApp before retrying'});}
  });
}

