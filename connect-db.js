import mongoose from "mongoose";

const DB_URL= `mongodb+srv://rahulbhuse2001:LxegVE7Qqy0AT7zD@moneymap.jccskg6.mongodb.net/HrDB?retryWrites=true&w=majority&appName=MoneyMap`

export const connectDB=async()=>{

    try{
        await mongoose.connect(DB_URL)
        console.log("DB connected")

    }
    catch(err){
        console.log(err)
    }

}
