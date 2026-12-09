// Read-only metadata export. No order or account mutation functions.
#property strict
#property script_show_inputs
input string SymbolsFile = "acg-mt5-session-symbols.txt";
input string OutputFile = "acg-mt5-sessions.tsv";

bool ExportLane(const int out,const string symbol,const int day,const bool trade)
{
   string lane=trade?"trade":"quote";
   for(uint index=0;index<64;index++)
   {
      datetime from=0,to=0;
      ResetLastError();
      bool ok=trade?SymbolInfoSessionTrade(symbol,(ENUM_DAY_OF_WEEK)day,index,from,to):
                    SymbolInfoSessionQuote(symbol,(ENUM_DAY_OF_WEEK)day,index,from,to);
      if(!ok)
      {
         // Retain the terminal error code for operator review; a missing
         // session is not by itself proof of a holiday or permanent closure.
         FileWrite(out,"END",symbol,day,lane,index,GetLastError());
         return true;
      }
      FileWrite(out,"SESSION",symbol,day,lane,index,(long)from,(long)to);
   }
   Print("Session limit exceeded for ",symbol," ",day," ",lane);
   return false;
}

void OnStart()
{
   if(!TerminalInfoInteger(TERMINAL_CONNECTED) || AccountInfoInteger(ACCOUNT_TRADE_ALLOWED))
   {
      Print("Connected investor-only terminal required.");
      return;
   }
   int in=FileOpen(SymbolsFile,FILE_READ|FILE_TXT|FILE_ANSI,0,CP_UTF8);
   if(in==INVALID_HANDLE){Print("Missing input symbol list");return;}
   int out=FileOpen(OutputFile,FILE_WRITE|FILE_CSV|FILE_ANSI,'\t',CP_UTF8);
   if(out==INVALID_HANDLE){FileClose(in);Print("Cannot open output");return;}
   FileWrite(out,"META","1",AccountInfoString(ACCOUNT_SERVER),(long)TimeTradeServer(),
             (long)TimeGMT(),TerminalInfoInteger(TERMINAL_BUILD));
   int count=0;
   bool complete=true;
   while(!FileIsEnding(in))
   {
      string symbol=FileReadString(in);
      StringTrimLeft(symbol);StringTrimRight(symbol);
      if(StringLen(symbol)==0)continue;
      if(count>=512 || !SymbolInfoInteger(symbol,SYMBOL_EXIST) ||
         !SymbolInfoInteger(symbol,SYMBOL_SELECT) || !SymbolIsSynchronized(symbol))
      {
         Print("Missing, unselected, or unsynchronized mapped symbol: ",symbol);
         complete=false;break;
      }
      FileWrite(out,"SYMBOL",symbol);
      for(int day=0;day<7;day++)
      {
         if(!ExportLane(out,symbol,day,true) || !ExportLane(out,symbol,day,false))
         {complete=false;break;}
      }
      if(!complete)break;
      count++;
   }
   if(complete && count>0 && TerminalInfoInteger(TERMINAL_CONNECTED))
      FileWrite(out,"COMPLETE",count);
   FileFlush(out);FileClose(out);FileClose(in);
   Print("ACG session export: ",count," symbols; complete=",complete);
}
